"""Worker frame ownership tests; optional native checks use an existing admitted bundle."""
import hashlib
from io import BytesIO
import json
import math
import os
from pathlib import Path
import runpy
import sys
import threading
import types
import unittest
import weakref
from unittest.mock import patch


WORKER = Path(__file__).resolve().parents[1] / 'worker.py'
with patch.object(sys, 'stdout', sys.stdout):
    worker = runpy.run_path(str(WORKER), run_name='worker_frames_test')
capture_frames = worker['capture_native_page_frames']


class Raster:
    def __init__(self, width, height, color):
        self.width, self.height, self.color = width, height, color
        self.closed = False
        self.copies = []

    def convert(self, mode):
        assert mode == 'RGB' and not self.closed
        copy = Raster(self.width, self.height, self.color)
        self.copies.append(copy)
        return copy

    def tobytes(self):
        assert not self.closed
        return self.color * self.width * self.height

    def close(self):
        self.closed = True


class Page:
    def __init__(self, number, width=2, height=1, valid=True):
        self.page_no = number
        self.size = types.SimpleNamespace(width=width, height=height)
        self.valid = valid
        self.scales = []
        self.images = []
        self.unloads = 0

    def is_valid(self):
        return self.valid

    def get_size(self):
        return self.size

    def get_page_image(self, scale=1):
        self.scales.append(scale)
        image = Raster(max(1, round(self.size.width * scale)),
                       max(1, round(self.size.height * scale)), b'\x01\x02\x03')
        self.images.append(image)
        return image

    def unload(self):
        self.unloads += 1


def backend_type(pages, random_access=False, count=None):
    class Backend:
        supports_random_page_access = random_access
        instances = []

        def __init__(self, *_args, **_kwargs):
            self.unloads = 0
            self.yielded = 0
            self.instances.append(self)

        def page_count(self):
            return len(pages) if count is None else count

        def is_valid(self):
            return True

        def iter_pages(self):
            for page in pages:
                self.yielded += 1
                yield page

        def load_page(self, index):
            return pages[index]

        def unload(self):
            self.unloads += 1

    return Backend


def legacy_imports():
    """Permit the old prepass to run so RED catches a real extra backend load."""
    modules = {name: types.ModuleType(name) for name in (
        'docling', 'docling.datamodel', 'docling.datamodel.document',
        'docling.datamodel.settings', 'docling.backend', 'docling.backend.pdf_backend')}

    class InputDocument:
        def __init__(self, backend, path_or_stream, backend_options=None, **_kwargs):
            self._backend = backend(self, path_or_stream, backend_options)
            self.valid = True

    modules['docling.datamodel.document'].InputDocument = InputDocument
    modules['docling.datamodel.settings'].DocumentLimits = types.SimpleNamespace
    modules['docling.backend.pdf_backend'].iter_pdf_page_backends = lambda backend, _pages: backend.iter_pages()
    return modules


class WorkerFrameTests(unittest.TestCase):
    def prepare(self, backend, original=b'original', source_format='pdf'):
        option = types.SimpleNamespace(backend=backend, backend_options=None)
        with patch.dict(sys.modules, legacy_imports()):
            capture = capture_frames(original, source_format, source_format, option)
        return capture, option

    def test_receipt_does_not_open_a_second_document_or_preconsume_its_pages(self):
        pages = [Page(2), Page(1)]
        backend = backend_type(pages)
        capture, option = self.prepare(backend)
        document = option.backend(None, BytesIO(b'original'), None)
        self.assertEqual(len(backend.instances), 1, 'receipt must share the conversion backend')
        self.assertEqual(document.yielded, 0, 'conversion owns when parsing begins')
        self.assertEqual(list(document.iter_pages()), pages)
        self.assertEqual([page.scales for page in pages], [[], []], 'queued pages must not materialize any receipt pixels')
        for page in pages:
            page.get_page_image(scale=1.0)
        packet = capture.snapshot()
        self.assertEqual([frame['page'] for frame in packet['pages']], [1, 2])
        self.assertEqual([frame['status'] for frame in packet['pages']], ['captured', 'captured'])
        self.assertEqual(packet['sourceHash'], hashlib.sha256(b'original').hexdigest())

    def test_borrowed_backend_images_and_pages_remain_live_for_conversion(self):
        page = Page(1)
        backend = backend_type([page])
        capture, option = self.prepare(backend)
        document = option.backend(None, BytesIO(), None)
        self.assertIs(next(document.iter_pages()), page)
        returned = page.get_page_image(scale=1.0)
        self.assertIs(returned, page.images[0], 'the original caller receives its original image object')
        frame = capture.snapshot()['pages'][0]
        self.assertEqual(frame['raster'], {
            'width': 2, 'height': 1,
            'rgbSha256': hashlib.sha256(b'\x01\x02\x03' * 2).hexdigest()})
        self.assertEqual(page.unloads, 0)
        self.assertEqual(document.unloads, 0)
        self.assertFalse(page.images[0].closed, 'the converter may own the returned image')
        self.assertTrue(page.images[0].copies[0].closed, 'only the receipt RGB copy is closed')

    def test_random_access_preserves_zero_based_load_and_native_one_based_identity(self):
        pages = [Page(1, 8192, 2), Page(2)]
        backend = backend_type(pages, random_access=True)
        capture, option = self.prepare(backend, source_format='image')
        document = option.backend(None, BytesIO(), None)
        self.assertIs(document.load_page(1), pages[1])
        self.assertIs(document.load_page(0), pages[0])
        self.assertEqual([page.scales for page in pages], [[], []])
        self.assertEqual(pages[0].get_page_image(scale=1.0).width, 8192)
        pages[1].get_page_image(scale=1.0)
        packet = capture.snapshot()
        self.assertEqual(pages[0].scales, [1.0, 0.5])
        self.assertEqual(pages[1].scales, [1.0])
        self.assertEqual(packet['pages'][0]['size'], {'width': 8192, 'height': 2})
        self.assertEqual(packet['pages'][0]['raster'], {
            'width': 4096, 'height': 1,
            'rgbSha256': hashlib.sha256(b'\x01\x02\x03' * 4096).hexdigest()})

    def test_failed_invalid_and_unobserved_pages_stay_explicitly_unavailable(self):
        for page in [Page(1, valid=False), Page(1, width=math.nan), Page(1, height=0)]:
            with self.subTest(size=page.size, valid=page.valid):
                backend = backend_type([page], count=2)
                capture, option = self.prepare(backend)
                document = option.backend(None, BytesIO(), None)
                self.assertIs(next(document.iter_pages()), page)
                self.assertEqual(capture.snapshot()['pages'], [
                    {'page': 1, 'status': 'unavailable', 'reasonCode': 'NATIVE_PAGE_FRAME_UNAVAILABLE'},
                    {'page': 2, 'status': 'unavailable', 'reasonCode': 'NATIVE_PAGE_FRAME_UNAVAILABLE'}])
                self.assertEqual(page.unloads, 0)

    def test_invalid_native_identity_invalidates_the_receipt_without_interfering(self):
        for numbers in [[1, 1], [0], [3], [True]]:
            with self.subTest(numbers=numbers):
                pages = [Page(number) for number in numbers]
                backend = backend_type(pages, count=2)
                capture, option = self.prepare(backend)
                document = option.backend(None, BytesIO(), None)
                self.assertEqual(list(document.iter_pages()), pages)
                packet = capture.snapshot()
                self.assertIsNone(packet['pageCount'])
                self.assertEqual(packet['reasonCode'], 'NATIVE_PAGE_FRAMES_UNAVAILABLE')
                self.assertEqual(packet['pages'], [])
                self.assertEqual([page.unloads for page in pages], [0] * len(pages))

    def test_stopping_conversion_does_not_drain_pages_or_publish_late_frames(self):
        backend = backend_type([Page(1), Page(2), Page(3)])
        capture, option = self.prepare(backend)
        document = option.backend(None, BytesIO(), None)
        iterator = document.iter_pages()
        next(iterator).get_page_image(scale=1.0)
        packet = capture.snapshot()
        self.assertEqual([frame['status'] for frame in packet['pages']], ['captured', 'unavailable', 'unavailable'])
        next(iterator)
        iterator.close()
        self.assertEqual(document.yielded, 2)
        self.assertEqual(capture.snapshot(), packet)
        self.assertEqual(document.unloads, 0)

    def test_unopened_and_inapplicable_sources_do_not_invent_native_frames(self):
        for source_format, reason in [('pdf', 'NATIVE_PAGE_FRAMES_UNAVAILABLE'),
                                      ('docx', 'NATIVE_PAGE_FRAMES_NOT_APPLICABLE')]:
            with self.subTest(source_format=source_format):
                backend = backend_type([Page(1)])
                capture, option = self.prepare(backend, source_format=source_format)
                self.assertEqual(backend.instances, [])
                self.assertEqual(capture.snapshot(), {
                    'version': 1, 'sourceHash': hashlib.sha256(b'original').hexdigest(),
                    'pageCount': None, 'pages': [], 'reasonCode': reason})
                if source_format == 'docx':
                    self.assertIs(option.backend, backend)

    def test_render_errors_and_oversized_rasters_do_not_escape_or_close_borrowed_images(self):
        class BadRaster(Page):
            def get_page_image(self, scale=1):
                image = Raster(4097, 1, b'\x01\x02\x03')
                self.images.append(image)
                return image
        class BrokenRender(Page):
            def get_page_image(self, scale=1):
                raise RuntimeError('native render failed')
        for page in [BadRaster(1), BrokenRender(1)]:
            with self.subTest(page=type(page).__name__):
                backend = backend_type([page])
                capture, option = self.prepare(backend)
                document = option.backend(None, BytesIO(), None)
                self.assertIs(next(document.iter_pages()), page)
                if isinstance(page, BrokenRender):
                    with self.assertRaisesRegex(RuntimeError, '^native render failed$'):
                        page.get_page_image(scale=1.0)
                else:
                    page.get_page_image(scale=1.0)
                self.assertEqual(capture.snapshot()['pages'], [
                    {'page': 1, 'status': 'unavailable', 'reasonCode': 'NATIVE_PAGE_FRAME_UNAVAILABLE'}])
                self.assertEqual(page.unloads, 0)
                for borrowed in page.images:
                    self.assertFalse(borrowed.closed)
                    self.assertTrue(borrowed.copies[0].closed)

    def test_unusable_native_page_count_cannot_claim_any_frames(self):
        for count in [0, 100001, True, 1.5]:
            with self.subTest(count=count):
                page = Page(1)
                backend = backend_type([page], count=count)
                capture, option = self.prepare(backend)
                document = option.backend(None, BytesIO(), None)
                self.assertIs(next(document.iter_pages()), page)
                self.assertIsNone(capture.snapshot()['pageCount'])
                self.assertEqual(page.scales, [])

    def test_finalized_metadata_cannot_be_invalidated_by_late_native_errors(self):
        class BrokenPage:
            @property
            def page_no(self):
                raise RuntimeError('late native result')
        backend = backend_type([Page(1), BrokenPage()])
        capture, option = self.prepare(backend)
        document = option.backend(None, BytesIO(), None)
        iterator = document.iter_pages()
        next(iterator).get_page_image(scale=1.0)
        packet = capture.snapshot()
        next(iterator)
        iterator.close()
        self.assertEqual(capture.snapshot(), packet)

    def test_finalization_does_not_wait_for_an_in_flight_renderer_or_publish_its_late_result(self):
        entered, release, finalized = threading.Event(), threading.Event(), threading.Event()
        class BlockingPage(Page):
            def get_page_image(self, scale=1):
                entered.set()
                release.wait(5)
                return super().get_page_image(scale)
        backend = backend_type([BlockingPage(1)])
        capture, option = self.prepare(backend)
        document = option.backend(None, BytesIO(), None)
        producer = threading.Thread(target=lambda: [page.get_page_image(scale=1.0) for page in document.iter_pages()])
        packet = []
        def finalize():
            packet.append(capture.snapshot())
            finalized.set()
        finalizer = threading.Thread(target=finalize)
        producer.start()
        try:
            self.assertTrue(entered.wait(1))
            finalizer.start()
            self.assertTrue(finalized.wait(1), 'finalization must not join a blocked native renderer')
        finally:
            release.set()
            producer.join(5)
            if finalizer.ident is not None:
                finalizer.join(5)
        self.assertFalse(producer.is_alive())
        self.assertEqual(packet[0]['pages'][0]['status'], 'unavailable')
        self.assertEqual(capture.snapshot(), packet[0])

    def test_nondefault_and_cropped_calls_do_not_create_a_default_cache_just_for_the_receipt(self):
        class CachedPage(Page):
            def __init__(self):
                super().__init__(1)
                self.default_cache = None

            def get_page_image(self, scale=1, cropbox=None):
                self.scales.append((scale, cropbox))
                image = Raster(2, 1, b'\x01\x02\x03')
                if scale == 1 and self.default_cache is None:
                    self.default_cache = image
                return image
        page = CachedPage()
        backend = backend_type([page])
        capture, option = self.prepare(backend)
        document = option.backend(None, BytesIO(), None)
        self.assertIs(next(document.iter_pages()), page)
        crop = object()
        image = page.get_page_image(2, cropbox=crop)
        self.assertEqual(page.scales, [(2, crop)])
        self.assertIsNone(page.default_cache)
        self.assertFalse(image.closed)
        page.get_page_image(scale=1)
        self.assertEqual(page.scales, [(2, crop), (1, None)])
        self.assertEqual(capture.snapshot()['pages'][0]['status'], 'captured')

    def test_observer_does_not_leave_a_page_bound_method_cycle_after_conversion_releases_it(self):
        class EphemeralBackend:
            supports_random_page_access = False

            def __init__(self, *_args):
                pass

            def is_valid(self):
                return True

            def page_count(self):
                return 1

            def iter_pages(self):
                yield Page(1)
        capture, option = self.prepare(EphemeralBackend)
        document = option.backend(None, BytesIO(), None)
        pages = list(document.iter_pages())
        page = pages.pop()
        page.get_page_image(scale=1)
        weak = weakref.ref(page)
        del page
        self.assertIsNone(weak(), 'no explicit cyclic GC should be needed to release the observed page')
        self.assertEqual(capture.snapshot()['pages'][0]['status'], 'captured')


def tiny_pdf():
    objects = [b'<< /Type /Catalog /Pages 2 0 R >>',
               b'<< /Type /Pages /Kids [3 0 R 5 0 R 7 0 R] /Count 3 >>']
    for number, geometry in [(3, b'/MediaBox [0 0 100 80]'),
                             (5, b'/MediaBox [0 0 100 80] /CropBox [10 10 70 50] /Rotate 90'),
                             (7, b'/MediaBox [0 0 4200 30]')]:
        objects.append(b'<< /Type /Page /Parent 2 0 R /Resources << >> ' + geometry +
                       f' /Contents {number + 1} 0 R >>'.encode())
        stream = b'0.2 0.4 0.7 rg 5 5 40 20 re f\n'
        objects.append(f'<< /Length {len(stream)} >>\nstream\n'.encode() + stream + b'endstream')
    pdf = bytearray(b'%PDF-1.7\n')
    offsets = [0]
    for number, obj in enumerate(objects, 1):
        offsets.append(len(pdf))
        pdf.extend(f'{number} 0 obj\n'.encode() + obj + b'\nendobj\n')
    xref = len(pdf)
    pdf.extend(f'xref\n0 {len(offsets)}\n0000000000 65535 f \n'.encode())
    for offset in offsets[1:]:
        pdf.extend(f'{offset:010d} 00000 n \n'.encode())
    pdf.extend(f'trailer\n<< /Size {len(offsets)} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n'.encode())
    return bytes(pdf)


@unittest.skipUnless(os.environ.get('JIWEI_DOCUMENT_FRAME_COMPONENT'), 'requires an existing admitted Docling bundle')
class ActualNativeFrameTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        component = Path(os.environ['JIWEI_DOCUMENT_FRAME_COMPONENT'])
        profile = json.loads((WORKER.parent / 'host-profile.json').read_text())
        assert hashlib.sha256((component / 'inventory.json').read_bytes()).hexdigest() == profile['inventoryHash']
        assert sys.version_info[:3] == (3, 12, 13)
        sys.path.append(str(component / 'runtime/lib/python3.12/site-packages'))
        from importlib.metadata import version
        assert version('docling') == '2.142.1'

    def compare(self, original, source_format):
        from docling.backend.docling_parse_backend import ThreadedDoclingParseDocumentBackend
        from docling.backend.image_backend import ImageDocumentBackend
        from docling.backend.pdf_backend import iter_pdf_page_backends
        from docling.datamodel.base_models import InputFormat
        from docling.datamodel.document import InputDocument
        backend = ThreadedDoclingParseDocumentBackend if source_format == 'pdf' else ImageDocumentBackend
        chosen = InputFormat.PDF if source_format == 'pdf' else InputFormat.IMAGE
        def open_document(selected):
            return InputDocument(path_or_stream=BytesIO(original), format=chosen,
                                 backend=selected, filename='source.' + source_format)
        # Independent reference: the exact sampling policy before this change.
        reference = open_document(backend)
        expected = []
        try:
            for page in iter_pdf_page_backends(reference._backend, range(1, reference.page_count + 1)):
                try:
                    size = page.get_size()
                    image = page.get_page_image(scale=min(1.0, 4096 / max(size.width, size.height))).convert('RGB')
                    try:
                        expected.append({'page': page.page_no, 'status': 'captured',
                                         'size': {'width': size.width, 'height': size.height},
                                         'raster': {'width': image.width, 'height': image.height,
                                                    'rgbSha256': hashlib.sha256(image.tobytes()).hexdigest()}})
                    finally:
                        image.close()
                finally:
                    page.unload()
        finally:
            reference._backend.unload()
        opens = []
        class CountedBackend(backend):
            def __init__(self, *args, **kwargs):
                opens.append(1)
                super().__init__(*args, **kwargs)
        option = types.SimpleNamespace(backend=CountedBackend, backend_options=None)
        capture = capture_frames(original, source_format, chosen, option)
        document = open_document(option.backend)
        try:
            self.assertEqual(len(opens), 1, 'actual conversion backend must be loaded exactly once')
            for page in iter_pdf_page_backends(document._backend, range(1, document.page_count + 1)):
                self.assertTrue(page.is_valid())
                if source_format == 'pdf':
                    self.assertIsNone(page._result._default_image, 'receipt must not populate a queued native RGBA cache')
                page.get_page_image(scale=1.0)  # Original pipeline can still consume this page.
                page.unload()
            self.assertEqual(capture.snapshot(), {
                'version': 1, 'sourceHash': hashlib.sha256(original).hexdigest(),
                'pageCount': document.page_count, 'pages': sorted(expected, key=lambda page: page['page'])})
        finally:
            document._backend.unload()

    def test_actual_pdf_loads_once_and_matches_native_rgb_for_crop_rotation_and_capped_scale(self):
        self.compare(tiny_pdf(), 'pdf')

    def test_actual_multiframe_and_oriented_images_match_native_rgb_and_dpi_geometry(self):
        from PIL import Image
        with Image.new('RGB', (16, 12), (10, 20, 30)) as first, Image.new('RGB', (12, 8), (90, 80, 70)) as second:
            frames = BytesIO()
            first.save(frames, format='TIFF', save_all=True, append_images=[second], dpi=(144, 72))
            self.compare(frames.getvalue(), 'image')
            oriented = BytesIO()
            exif = first.getexif()
            exif[274] = 6
            first.save(oriented, format='JPEG', dpi=(144, 72), exif=exif)
            self.compare(oriented.getvalue(), 'image')


if __name__ == '__main__':
    unittest.main()
