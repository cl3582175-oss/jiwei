"""Exercise the approved Docling scheduler, without loading models or decoding PDFs.

Only the backend/model payloads are substitutes. The producer, bounded queues,
stage threads, shared executor, result integration and cleanup are upstream code.
Actual native decoding and model output still require the document integration run.
"""
import ast
import hashlib
import itertools
import json
import os
from pathlib import Path
import runpy
import sys
import threading
import time
import types
import unittest
from unittest.mock import patch


WORKER = Path(__file__).resolve().parents[1] / 'worker.py'
with patch.object(sys, 'stdout', sys.stdout):
    worker = runpy.run_path(str(WORKER), run_name='worker_backpressure_test')


def configured_literals(constructor, names):
    """Use the worker's constructor arguments, rather than copying its settings."""
    calls = [node for node in ast.walk(ast.parse(WORKER.read_text()))
             if isinstance(node, ast.Call) and isinstance(node.func, ast.Name)
             and node.func.id == constructor]
    assert len(calls) == 1
    return {keyword.arg: ast.literal_eval(keyword.value)
            for keyword in calls[0].keywords if keyword.arg in names}


@unittest.skipUnless(os.environ.get('JIWEI_DOCUMENT_FRAME_COMPONENT'),
                     'requires the existing approved Docling runtime')
class ActualBackpressureTests(unittest.TestCase):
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
        from docling.datamodel.pipeline_options import PdfPipelineOptions
        from docling.backend.pdf_backend import PdfDocumentBackend
        from docling_core.types.doc import Size
        from docling_core.types.doc.page import SegmentedPdfPage
        cls.docling = standard_pdf_pipeline
        cls.PdfPipelineOptions = PdfPipelineOptions
        cls.PdfDocumentBackend = PdfDocumentBackend
        cls.Size = Size
        cls.SegmentedPdfPage = SegmentedPdfPage

    def start_conversion(self, queue_size=None, timeout=None, failed_page=None):
        settings = configured_literals('PdfPipelineOptions', {
            'queue_max_size', 'layout_batch_size', 'do_ocr',
            'do_table_structure', 'generate_parsed_pages'})
        if queue_size is not None:
            settings['queue_max_size'] = queue_size
        options = self.PdfPipelineOptions(**settings)
        # Shorten test polling/shutdown only; OCR/table retain their actual
        # default batch limits (> queue capacity), as in the production worker.
        options.batch_polling_interval_seconds = 0.005
        options.stage_shutdown_timeout_seconds = 1
        options.document_timeout = timeout
        self.assertGreater(options.ocr_batch_size, 1)
        self.assertGreater(options.table_batch_size, 1)
        self.assertTrue(options.generate_parsed_pages)

        state = types.SimpleNamespace(
            release=threading.Event(), entered=threading.Event(),
            decoded=[], parsed={}, seen={}, contexts=[], errors=[],
            completed=[], pools=[], options=options)
        test = self
        page_order = [3, 1, 4, 2, *range(5, 20)]

        class Backend(self.PdfDocumentBackend):
            supports_random_page_access = False

            def __init__(self):
                pass

            def is_valid(self):
                return True

            def page_count(self):
                return len(page_order)

            def load_page(self, page_no):
                raise AssertionError('the real producer must use iter_pages')

            def iter_pages(self):
                for number in page_order:
                    state.decoded.append(number)
                    parsed = test.SegmentedPdfPage.model_construct(
                        char_cells=[], word_cells=[], textline_cells=[])
                    state.parsed[number] = parsed
                    yield types.SimpleNamespace(
                        page_no=number, parsed=parsed, is_valid=lambda: True,
                        get_size=lambda: test.Size(width=600, height=800),
                        unload=lambda: None)

            def unload(self):
                pass

        class Model:
            requires_layout_postprocessing = True

            def __init__(self, name):
                self.name = name

            def __call__(self, result, pages):
                for page in pages:
                    if self.name == 'preprocess':
                        page.parsed_page = page._backend.parsed
                        if not state.entered.is_set():
                            state.entered.set()
                            if not state.release.wait(5):
                                raise TimeoutError('test did not release preprocessing')
                    state.seen.setdefault(self.name, []).append((page, page.parsed_page))
                    if self.name == 'layout' and page.page_no == failed_page:
                        raise RuntimeError('controlled model failure')
                    yield page

        def initialize(pipeline, pipeline_options):
            pipeline.pipeline_options = pipeline_options
            pipeline.keep_images = False
            pipeline.keep_backend = False
            pipeline._run_seq = itertools.count(1)
            pipeline._idle_model_threads = []
            pipeline._model_threads_lock = threading.Lock()
            for stage, attribute in (
                ('preprocess', 'preprocessing_model'), ('layout', 'layout_model'),
                ('ocr', 'ocr_model'), ('layout_postprocess', 'layout_postprocessing_model'),
                ('table', 'table_model'), ('assemble', 'assemble_model')):
                setattr(pipeline, attribute, Model(stage))

        with patch.object(self.docling.StandardPdfPipeline, '__init__', initialize):
            pipeline = worker['serial_inference_pipeline'](self.docling.StandardPdfPipeline)(options)
        create_context = pipeline._create_run_ctx

        def observe_context():
            context = create_context()
            state.contexts.append(context)
            state.pools.extend(context.model_threads.values())
            return context

        pipeline._create_run_ctx = observe_context
        state.pipeline = pipeline
        progress = types.SimpleNamespace(
            page_completed=lambda page_no, **kwargs: state.completed.append((page_no, kwargs)),
            fail_unfinished_pages=lambda *args, **kwargs: None)
        state.result = types.SimpleNamespace(
            input=types.SimpleNamespace(_backend=Backend(), page_count=len(page_order),
                                        limits=types.SimpleNamespace(page_range=(1, len(page_order)))),
            pages=[], errors=[], _page_sizes_by_no={}, _progress=progress, status=None)

        def convert():
            try:
                pipeline._build_document(state.result)
            except BaseException as error:
                state.errors.append(error)

        state.thread = threading.Thread(target=convert, daemon=True)
        state.thread.start()
        self.addCleanup(self.close_conversion, state)
        self.assertTrue(state.entered.wait(3))
        # One page in preprocessing, capacity waiting, and one attached backend
        # blocked in the real producer's next put. Nothing else can be fetched.
        self.wait_for(lambda: len(state.decoded) >= options.queue_max_size + 2)
        return state

    def wait_for(self, predicate):
        deadline = time.monotonic() + 3
        while not predicate() and time.monotonic() < deadline:
            time.sleep(0.002)
        self.assertTrue(predicate())

    def close_conversion(self, state):
        state.release.set()
        state.thread.join(5)
        for pool in set(state.pools):
            pool.shutdown(wait=True, cancel_futures=True)
        self.assertFalse(state.thread.is_alive(), 'the upstream producer/stages must stop')
        for context in state.contexts:
            self.assertTrue(all(not stage._thread.is_alive() for stage in context.stages))

    def assert_all_pages(self, state, missing=()):
        state.release.set()
        state.thread.join(5)
        self.assertFalse(state.thread.is_alive())
        self.assertEqual(state.errors, [])
        expected = [number for number in range(1, 20) if number not in missing]
        self.assertEqual([page.page_no for page in state.result.pages], expected)
        self.assertEqual(sorted(state.decoded), list(range(1, 20)))
        original_pages = {page.page_no: page for page, _ in state.seen['preprocess']}
        for name in ['preprocess', 'layout', 'ocr', 'layout_postprocess', 'table', 'assemble']:
            seen = state.seen[name]
            stage_expected = list(range(1, 20)) if name in ['preprocess', 'layout'] else expected
            self.assertEqual(sorted(page.page_no for page, _ in seen), stage_expected)
            for page, parsed in seen:
                self.assertIs(page, original_pages[page.page_no])
                self.assertIs(parsed, state.parsed[page.page_no])
        for page in state.result.pages:
            self.assertIs(page, original_pages[page.page_no])
            self.assertIs(page.parsed_page, state.parsed[page.page_no])
            self.assertIsNone(page._backend)
        self.assertEqual(len({id(pool) for pool in state.pools}), 1)

    def test_worker_backpressure_stops_producer_at_three_attached_pages_then_keeps_all_pages(self):
        state = self.start_conversion()
        self.assertLessEqual(len(state.decoded), 3,
                             'the worker must not retain a four-page producer queue')
        self.assert_all_pages(state)
        self.assertEqual(state.result.status, self.docling.ConversionStatus.SUCCESS)

    def test_four_slot_control_really_fetches_more_pages_before_backpressure(self):
        state = self.start_conversion(queue_size=4)
        self.assertEqual(len(state.decoded), 6)
        self.assert_all_pages(state)

    def test_model_failure_flows_through_full_queues_without_losing_other_pages(self):
        state = self.start_conversion(failed_page=7)
        self.assert_all_pages(state, missing=(7,))
        self.assertEqual(state.result.status, self.docling.ConversionStatus.PARTIAL_SUCCESS)
        self.assertEqual([error.page_no for error in state.result.errors], [7])

    def test_timeout_closes_full_input_and_wakes_blocked_producer(self):
        state = self.start_conversion(timeout=0.05)
        self.wait_for(lambda: state.contexts[0].first_stage.input_queue.closed)
        fetched_at_close = len(state.decoded)
        state.release.set()
        state.thread.join(5)
        self.assertFalse(state.thread.is_alive())
        self.assertEqual(state.errors, [])
        self.assertEqual(len(state.decoded), fetched_at_close)
        self.assertLess(fetched_at_close, 19)
        self.assertEqual(state.result.status, self.docling.ConversionStatus.PARTIAL_SUCCESS)
        self.assertTrue(state.result.errors)


if __name__ == '__main__':
    unittest.main()
