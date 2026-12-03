"""Real-thread tests for the worker's model-call gate, without loading any model."""
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import runpy
import sys
import threading
import types
import unittest
from unittest.mock import patch


WORKER = Path(__file__).resolve().parents[1] / 'worker.py'
with patch.object(sys, 'stdout', sys.stdout):
    worker = runpy.run_path(str(WORKER), run_name='worker_inference_test')
# Before the gate exists, exercise the original unwrapped pipeline so RED is
# observable overlapping work, rather than a missing-symbol/import failure.
serial_pipeline = worker.get('serial_inference_pipeline', lambda base: base)
NAMES = ('layout_model', 'ocr_model', 'table_model')


class Model:
    def __init__(self, name):
        self.name = name
        self.options = object()
        self.requires_layout_postprocessing = True
        self.calls = []

    def __call__(self, *args, **kwargs):
        self.calls.append((args, kwargs))
        yield from args[1]


class Pipeline:
    """Only the public constructor/model attributes consumed by the real subclass."""
    def __init__(self, pipeline_options, construction_token=None):
        self.pipeline_options = pipeline_options
        self.construction_token = construction_token
        self.preprocessing_model = object()
        self.assemble_model = object()
        self.raw_models = pipeline_options.models
        for name in NAMES:
            setattr(self, name, self.raw_models[name])


def options(models=None):
    return types.SimpleNamespace(models=models or {name: Model(name) for name in NAMES})


class InFlight:
    def __init__(self):
        self.lock = threading.Lock()
        self.active = 0
        self.peak = 0
        self.entered = threading.Event()
        self.overlap = threading.Event()

    @contextmanager
    def work(self):
        with self.lock:
            self.active += 1
            self.peak = max(self.peak, self.active)
            self.entered.set()
            if self.active >= 2:
                self.overlap.set()
        try:
            yield
        finally:
            with self.lock:
                self.active -= 1


class InferenceGateTests(unittest.TestCase):
    def concurrent_work(self, factory, eager=False):
        flight = InFlight()
        release = threading.Event()
        ready = threading.Barrier(4)
        pages = [object(), object()]
        context = object()
        errors, results = [], {}

        class GeneratorWork(Model):
            def __call__(self, conv_res, page_batch):
                with flight.work():
                    # Keep real work active after the first yield. Locking only
                    # generator construction or only its first next() is unsafe.
                    yield page_batch[0]
                    if not release.wait(3):
                        raise TimeoutError('test release did not arrive')
                    yield page_batch[1]

        class EagerWork(Model):
            def __call__(self, conv_res, page_batch):
                with flight.work():
                    if not release.wait(3):
                        raise TimeoutError('test release did not arrive')
                return iter(page_batch)

        model_type = EagerWork if eager else GeneratorWork
        pipeline = factory(Pipeline)(options({name: model_type(name) for name in NAMES}))

        def consume(name):
            try:
                ready.wait(2)
                # This is the real ThreadedPipelineStage consumption boundary:
                # list(model(...)) completes before any downstream queue put.
                results[name] = list(getattr(pipeline, name)(context, pages))
            except BaseException as error:
                errors.append(error)

        threads = [threading.Thread(target=consume, args=(name,), daemon=True) for name in NAMES]
        for thread in threads:
            thread.start()
        try:
            ready.wait(2)
            self.assertTrue(flight.entered.wait(2))
            flight.overlap.wait(0.2)
        finally:
            release.set()
            for thread in threads:
                thread.join(2)
        self.assertFalse(any(thread.is_alive() for thread in threads))
        self.assertEqual(errors, [])
        self.assertEqual(set(results), set(NAMES))
        for result in results.values():
            self.assertEqual(result, pages)
            self.assertTrue(all(actual is expected for actual, expected in zip(result, pages)))
        self.assertEqual(flight.active, 0)
        return flight.peak

    def test_ungated_control_really_overlaps_model_generator_work(self):
        self.assertGreaterEqual(self.concurrent_work(lambda base: base), 2)

    def test_shared_gate_covers_complete_generator_iteration_and_eager_model_work(self):
        for eager in [False, True]:
            with self.subTest(eager=eager):
                self.assertEqual(self.concurrent_work(serial_pipeline, eager), 1)

    def test_public_pipeline_constructor_model_metadata_arguments_and_page_identity_are_preserved(self):
        supplied = options()
        token, context, first, second, keyword = object(), object(), object(), object(), object()
        pipeline = serial_pipeline(Pipeline)(supplied, construction_token=token)
        self.assertIsInstance(pipeline, Pipeline)
        self.assertIs(pipeline.pipeline_options, supplied)
        self.assertIs(pipeline.construction_token, token)
        before_preprocess, before_assemble = pipeline.preprocessing_model, pipeline.assemble_model
        for name in NAMES:
            wrapped, original = getattr(pipeline, name), supplied.models[name]
            pages = [first, second]
            returned = list(wrapped(context, pages, marker=keyword))
            self.assertEqual(returned, pages)
            self.assertIs(returned[0], first)
            self.assertIs(returned[1], second)
            self.assertIs(wrapped.options, original.options)
            self.assertTrue(wrapped.requires_layout_postprocessing)
            args, kwargs = original.calls[0]
            self.assertIs(args[0], context)
            self.assertIs(args[1], pages)
            self.assertEqual(kwargs, {'marker': keyword})
        self.assertIs(pipeline.preprocessing_model, before_preprocess)
        self.assertIs(pipeline.assemble_model, before_assemble)

    def assert_model_can_finish_on_another_thread(self, pipeline):
        finished, errors = threading.Event(), []
        def consume():
            try:
                list(pipeline.ocr_model(object(), [object()]))
                finished.set()
            except BaseException as error:
                errors.append(error)
        thread = threading.Thread(target=consume, daemon=True)
        thread.start()
        thread.join(2)
        self.assertFalse(thread.is_alive(), 'another model must not inherit an abandoned gate')
        self.assertTrue(finished.is_set())
        self.assertEqual(errors, [])

    def test_original_model_exception_propagates_and_releases_the_gate(self):
        for before_first_yield in [True, False]:
            with self.subTest(before_first_yield=before_first_yield):
                failure = RuntimeError('original inference failure')
                class FailingModel(Model):
                    def __call__(self, context, pages):
                        if not before_first_yield:
                            yield pages[0]
                        raise failure
                supplied = options()
                supplied.models['layout_model'] = FailingModel('layout_model')
                pipeline = serial_pipeline(Pipeline)(supplied)
                with self.assertRaises(RuntimeError) as caught:
                    list(pipeline.layout_model(object(), [object()]))
                self.assertIs(caught.exception, failure)
                self.assert_model_can_finish_on_another_thread(pipeline)

    def test_generator_close_reaches_underlying_finally_and_releases_a_waiting_model(self):
        closed, attempted, entered = threading.Event(), threading.Event(), threading.Event()
        class PausedModel(Model):
            def __call__(self, context, pages):
                try:
                    yield pages[0]
                    yield pages[1]
                finally:
                    closed.set()
        class WaitingModel(Model):
            def __call__(self, context, pages):
                entered.set()
                yield from pages
        supplied = options()
        supplied.models.update(layout_model=PausedModel('layout'), ocr_model=WaitingModel('ocr'))
        pipeline = serial_pipeline(Pipeline)(supplied)
        generator = pipeline.layout_model(object(), [object(), object()])
        next(generator)
        def waiting():
            attempted.set()
            list(pipeline.ocr_model(object(), [object()]))
        waiter = threading.Thread(target=waiting, daemon=True)
        waiter.start()
        try:
            self.assertTrue(attempted.wait(2))
            self.assertFalse(entered.wait(0.1), 'the first generator still owns the gate between yields')
        finally:
            generator.close()
            waiter.join(2)
        self.assertTrue(closed.is_set())
        self.assertTrue(entered.is_set())
        self.assertFalse(waiter.is_alive())

    def test_same_thread_nested_model_call_can_reenter_without_deadlock(self):
        supplied = options()
        nested_results, outer_results = [], []
        pipeline = None
        class NestedModel(Model):
            def __call__(self, context, pages):
                nested_results.extend(pipeline.ocr_model(context, pages))
                yield from pages
        supplied.models['layout_model'] = NestedModel('layout')
        pipeline = serial_pipeline(Pipeline)(supplied)
        pages = [object(), object()]
        thread = threading.Thread(target=lambda: outer_results.extend(pipeline.layout_model(object(), pages)), daemon=True)
        thread.start()
        thread.join(2)
        self.assertFalse(thread.is_alive(), 'a non-reentrant gate would deadlock nested execution')
        self.assertEqual(nested_results, pages)
        self.assertEqual(outer_results, pages)


@unittest.skipUnless(os.environ.get('JIWEI_DOCUMENT_FRAME_COMPONENT'), 'requires the existing approved Docling runtime')
class ActualModelExecutorTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        component = Path(os.environ['JIWEI_DOCUMENT_FRAME_COMPONENT'])
        profile = json.loads((WORKER.parent / 'host-profile.json').read_text())
        assert hashlib.sha256((component / 'inventory.json').read_bytes()).hexdigest() == profile['inventoryHash']
        assert sys.version_info[:3] == (3, 12, 13)
        sys.path.append(str(component / 'runtime/lib/python3.12/site-packages'))
        from importlib.metadata import version
        assert version('docling') == '2.142.1'
        from docling.pipeline import standard_pdf_pipeline
        from docling.datamodel.base_models import Page
        cls.docling = standard_pdf_pipeline
        cls.Page = Page

    def make_pipeline(self, records, flight):
        class RecordingModel(Model):
            def __call__(self, context, pages):
                with flight.work():
                    records.append((self.name, threading.get_ident(), context, pages))
                    yield from pages

        def initialize_without_loading_models(pipeline, *args, **kwargs):
            pipeline._idle_model_threads = []
            pipeline._model_threads_lock = threading.Lock()
            for stage, attribute in (
                ('layout', 'layout_model'), ('ocr', 'ocr_model'),
                ('table', 'table_model'), ('layout_postprocess', 'layout_postprocessing_model'),
                ('assemble', 'assemble_model')):
                setattr(pipeline, attribute, RecordingModel(stage))

        # Only heavy construction is replaced. Pool borrowing/returning and
        # ThreadedPipelineStage below are the approved installed Docling code.
        with patch.object(self.docling.StandardPdfPipeline, '__init__', initialize_without_loading_models):
            return serial_pipeline(self.docling.StandardPdfPipeline)(object())

    def stage(self, pipeline, pools, name, postprocess=None):
        attribute = 'layout_postprocessing_model' if name == 'layout_postprocess' else f'{name}_model'
        stage = self.docling.ThreadedPipelineStage(
            name=name, model=getattr(pipeline, attribute), batch_size=1,
            batch_timeout=0.01, queue_max_size=4, shutdown_timeout=1,
            model_executor=pools[name], postprocess=postprocess)
        stage._running = True
        return stage

    @staticmethod
    def close_pools(pools):
        for executor in set(pools.values()):
            executor.shutdown(wait=True, cancel_futures=True)

    def run_sequential_stages(self, pipeline, pools, names=None):
        context = object()
        stages = []
        for number, name in enumerate(names or pools, 1):
            stage = self.stage(pipeline, pools, name)
            stages.append(stage)
            pages = [self.Page(page_no=number)]
            result = stage._run_model(context, pages)
            self.assertEqual(len(result), 1)
            self.assertIs(result[0], pages[0])
        return stages

    def test_real_parent_control_keeps_three_executor_threads_despite_serial_model_execution(self):
        records, flight = [], InFlight()
        pipeline = self.make_pipeline(records, flight)
        pools = self.docling.StandardPdfPipeline._borrow_model_threads(pipeline)
        try:
            self.run_sequential_stages(pipeline, pools, ('layout', 'ocr', 'table'))
            self.assertEqual(flight.peak, 1)
            self.assertEqual(len({record[1] for record in records}), 3)
        finally:
            self.close_pools(pools)

    def test_all_five_real_stage_model_calls_run_on_one_executor_thread(self):
        records, flight = [], InFlight()
        pipeline = self.make_pipeline(records, flight)
        pools = pipeline._borrow_model_threads()
        try:
            self.run_sequential_stages(pipeline, pools)
            self.assertEqual({record[0] for record in records}, {'layout', 'ocr', 'layout_postprocess', 'table', 'assemble'})
            self.assertEqual(flight.peak, 1)
            self.assertEqual(len({record[1] for record in records}), 1,
                             'serial calls must share one real executor thread, not five thread-local states')
        finally:
            self.close_pools(pools)

    def test_actual_stage_emit_happens_outside_the_shared_model_executor(self):
        records, emitted, flight = [], [], InFlight()
        pipeline = self.make_pipeline(records, flight)
        pools = pipeline._borrow_model_threads()
        stages, outputs = [], []
        try:
            for number, name in enumerate(pools, 1):
                stage = self.stage(pipeline, pools, name,
                                   postprocess=lambda item: emitted.append((threading.get_ident(), item.payload)))
                stage._running = False
                output = self.docling.ThreadedQueue(4)
                stage.add_output_queue(output)
                stages.append(stage)
                page = self.Page(page_no=number)
                outputs.append((output, page))
                stage.start()
                self.assertTrue(stage.input_queue.put(self.docling.ThreadedItem(
                    payload=page, run_id=1, page_no=number, conv_res=None)))
                stage.input_queue.close()
            for output, page in outputs:
                batch = output.get_batch(1, timeout=2)
                self.assertEqual(len(batch), 1)
                self.assertIs(batch[0].payload, page)
                self.assertIsNone(batch[0].error)
            model_threads = {record[1] for record in records}
            self.assertEqual(len(model_threads), 1)
            self.assertEqual(flight.peak, 1)
            self.assertEqual(len(emitted), 5)
            self.assertTrue(model_threads.isdisjoint({entry[0] for entry in emitted}),
                            'queue publication must not block the shared model executor')
        finally:
            for stage in stages:
                stage.stop()
            self.close_pools(pools)

    def test_parent_idle_pool_reuses_the_actual_worker_after_a_model_exception(self):
        records, flight = [], InFlight()
        pipeline = self.make_pipeline(records, flight)
        pools = pipeline._borrow_model_threads()
        borrowed = pools
        try:
            first_stages = self.run_sequential_stages(pipeline, pools)
            first_threads = {record[1] for record in records}
            pipeline._return_model_threads(pools, first_stages)
            borrowed = pipeline._borrow_model_threads()
            records.clear()
            self.run_sequential_stages(pipeline, borrowed)
            self.assertEqual({record[1] for record in records}, first_threads)
            self.assertEqual(len(first_threads), 1)

            failure = RuntimeError('model worker failure')
            failed_on = []
            class FailingModel:
                def __call__(self, context, pages):
                    failed_on.append(threading.get_ident())
                    yield pages[0]
                    raise failure
            stage = self.stage(pipeline, borrowed, 'layout')
            stage.model = worker['SerializedInferenceModel'](FailingModel(), threading.RLock())
            with self.assertRaises(RuntimeError) as caught:
                stage._run_model(object(), [self.Page(page_no=6)])
            self.assertIs(caught.exception, failure)
            pipeline._return_model_threads(borrowed, [stage])
            borrowed = pipeline._borrow_model_threads()
            records.clear()
            self.run_sequential_stages(pipeline, borrowed, ('ocr',))
            self.assertEqual({record[1] for record in records}, set(failed_on))
        finally:
            self.close_pools(pools)
            self.close_pools(borrowed)

    def test_parent_hung_work_path_cancels_queued_work_and_repeated_alias_shutdown_is_safe(self):
        records, flight = [], InFlight()
        pipeline = self.make_pipeline(records, flight)
        pools = pipeline._borrow_model_threads()
        entered, release = threading.Event(), threading.Event()
        queued_ran = []
        first = next(iter(pools))
        def running():
            entered.set()
            if not release.wait(3):
                raise TimeoutError('test release did not arrive')
            return threading.get_ident()
        pending = []
        busy = pools[first].submit(running)
        try:
            self.assertTrue(entered.wait(2))
            for name in pools:
                if name != first:
                    pending.append(pools[name].submit(lambda: queued_ran.append(1)))
            stage = self.stage(pipeline, pools, first)
            stage._model_call = busy
            pipeline._return_model_threads(pools, [stage])
            for executor in pools.values():
                executor.shutdown(wait=False, cancel_futures=True)
                with self.assertRaises(RuntimeError):
                    executor.submit(lambda: None)
            self.assertTrue(all(future.cancelled() for future in pending))
            self.assertEqual(queued_ran, [])
            self.assertEqual(pipeline._idle_model_threads, [])
        finally:
            release.set()
            busy.result(timeout=2)
            self.close_pools(pools)


if __name__ == '__main__':
    unittest.main()
