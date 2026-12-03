"""Fixed offline worker. Input is data; paths/options are chosen by the main owner."""
import hashlib
import gzip
import gc
import json
import math
import os
from pathlib import Path
import resource
import socket
import sys
import threading
import time
import weakref

PROTOCOL = 'jiwei-document-worker-v2'
MAX_REQUEST = 65536
MAX_ARTIFACT = 40 * 1024 * 1024
MAX_EXPANDED_ARTIFACT = 128 * 1024 * 1024
phase = 'BOOTSTRAP'
worker_started_at = time.monotonic()
measured_artifact_bytes = None
measured_expanded_artifact_bytes = None
wire = sys.stdout
sys.stdout = sys.stderr


def emit(value):
    wire.write(json.dumps(value, separators=(',', ':')) + '\n')
    wire.flush()


def enter_phase(request, entered):
    """An actual cumulative process sample, not an independent phase duration.
    IMPORT is the first observed point after bootstrap; never invent process zero.
    """
    usage = resource.getrusage(resource.RUSAGE_SELF)
    emit({'type': 'phase', 'protocol': PROTOCOL, 'requestId': request['requestId'],
          'operation': request['operation'], 'phase': entered,
          'cpuSeconds': usage.ru_utime + usage.ru_stime,
          'elapsedMs': (time.monotonic() - worker_started_at) * 1000,
          'maxRSSBytes': usage.ru_maxrss})


def read_request():
    line = sys.stdin.buffer.readline(MAX_REQUEST + 1)
    if len(line) > MAX_REQUEST or not line.endswith(b'\n'):
        raise ValueError('PROTOCOL_INVALID')
    request = json.loads(line)
    required = {'protocol', 'requestId', 'sourceHash', 'binding', 'profileHash', 'inventoryHash', 'format', 'sourceBytes', 'parentPid', 'operation', 'inputs', 'budget'}
    syntax = request.get('operation') == 'syntax'
    if syntax:
        required |= {'sourceExtension', 'language'}
    if set(request) != required or request['protocol'] != PROTOCOL or request['format'] not in (['code'] if syntax else ['pdf', 'docx', 'pptx', 'image']):
        raise ValueError('PROTOCOL_INVALID')
    if syntax and {'py': 'python', 'js': 'javascript', 'jsx': 'javascript', 'ts': 'typescript', 'tsx': 'tsx'}.get(request['sourceExtension']) != request['language']:
        raise ValueError('PROTOCOL_INVALID')
    budget = request['budget']
    if request['operation'] not in ['docling', 'syntax'] or request['inputs'] != {} or not isinstance(budget, dict) or set(budget) != {'cpuSeconds', 'scratchBytes'}:
        raise ValueError('PROTOCOL_INVALID')
    if type(budget['cpuSeconds']) not in (int, float) or not math.isfinite(budget['cpuSeconds']) or not 0 < budget['cpuSeconds'] <= 1080 or type(budget['scratchBytes']) is not int or not 0 < budget['scratchBytes'] <= 256 * 1024 * 1024:
        raise ValueError('PROTOCOL_INVALID')
    for field in ['sourceHash', 'profileHash', 'inventoryHash']:
        if not isinstance(request[field], str) or len(request[field]) != 64 or any(c not in '0123456789abcdef' for c in request[field]):
            raise ValueError('PROTOCOL_INVALID')
    if type(request['sourceBytes']) is not int or not 0 < request['sourceBytes'] <= (8 if syntax else 64) * 1024 * 1024:
        raise ValueError('INPUT_LIMIT')
    if not isinstance(request['parentPid'], int) or os.getppid() != request['parentPid']:
        raise ValueError('PARENT_MISMATCH')
    return request


def isolate_check(bundle, source, scratch):
    denied = []
    actions = {
        'input_write': lambda: source.open('ab'),
        'runtime_write': lambda: (bundle / 'runtime/bin/python3.12').open('ab'),
        'model_write': lambda: (bundle / 'models/docling-project--docling-layout-heron/config.json').open('ab'),
        'ungranted_read': lambda: (source.parent.parent / 'deny-canary').open('rb'),
    }
    for name, action in actions.items():
        try:
            handle = action()
            handle.close()
            raise ValueError('ISOLATION_FAILED')
        except PermissionError:
            denied.append(name)
    for name, address in [('outbound', ('1.1.1.1', 443)), ('loopback', ('127.0.0.1', 9))]:
        with socket.socket() as sock:
            sock.settimeout(0.2)
            try:
                sock.connect(address)
                raise ValueError('ISOLATION_FAILED')
            except PermissionError:
                denied.append(name)
    return denied


def syntax_packet(original, language, request):
    """Actual CST only. Source text is never evaluated or used as an import path."""
    global phase
    try:
        original.decode('utf-8-sig', 'strict')
    except UnicodeDecodeError:
        raise ValueError('DOCUMENT_CODE_ENCODING_UNAVAILABLE')
    from importlib.metadata import version
    from tree_sitter import Language, Parser
    import tree_sitter_python
    import tree_sitter_javascript
    import tree_sitter_typescript
    factories = {
        'python': ('tree-sitter-python', '0.25.0', tree_sitter_python.language),
        'javascript': ('tree-sitter-javascript', '0.25.0', tree_sitter_javascript.language),
        'typescript': ('tree-sitter-typescript', '0.23.2', tree_sitter_typescript.language_typescript),
        'tsx': ('tree-sitter-typescript', '0.23.2', tree_sitter_typescript.language_tsx),
    }
    if language not in factories:
        raise ValueError('DOCUMENT_GRAMMAR_UNAVAILABLE')
    name, expected, factory = factories[language]
    if version('tree-sitter') != '0.26.0' or version(name) != expected:
        raise ValueError('RUNTIME_MISMATCH')
    bom = 3 if original.startswith(b'\xef\xbb\xbf') else 0
    data = original[bom:]
    phase = 'CONFIGURE'
    enter_phase(request, 'CONFIGURE')
    parser = Parser(Language(factory()))
    phase = 'CONVERT'
    enter_phase(request, 'CONVERT')
    tree = parser.parse(data)
    nodes = []
    pending = [(tree.root_node, None, 0, None)]
    while pending:
        node, parent, order, field = pending.pop()
        index = len(nodes)
        if index >= 90000:
            raise ValueError('DOCUMENT_CST_NODE_LIMIT')
        nodes.append({'index': index, 'parent': parent, 'order': order, 'field': field,
                      'type': node.type, 'named': node.is_named, 'missing': node.is_missing,
                      'error': node.is_error, 'hasError': node.has_error,
                      'startByte': node.start_byte, 'endByte': node.end_byte,
                      'startPoint': list(node.start_point), 'endPoint': list(node.end_point),
                      'childCount': node.child_count})
        # Read each child list once; repeated node.children materialization is quadratic on wide modules.
        children = node.children
        for i in range(len(children) - 1, -1, -1):
            pending.append((children[i], index, i, node.field_name_for_child(i)))
    return {'format': 'tree-sitter-native-v1', 'sourceHash': hashlib.sha256(original).hexdigest(),
            'sourceBytes': len(original), 'parserBytes': len(data), 'bomBytes': bom, 'language': language,
            'grammar': {'name': name, 'version': expected, 'coreVersion': '0.26.0'},
            'hasError': tree.root_node.has_error, 'nodes': nodes}


def compress_docling_artifact(payload):
    """Complete byte-preserving transport; decoded size remains independently bounded."""
    global measured_expanded_artifact_bytes
    measured_expanded_artifact_bytes = len(payload)
    if len(payload) > MAX_EXPANDED_ARTIFACT:
        raise ValueError('ARTIFACT_LIMIT')
    return gzip.compress(payload, compresslevel=1, mtime=0)


class NativePageFrameCapture:
    """Metadata only. Docling retains ownership of every backend and cached image."""
    def __init__(self, original, source_format):
        self.source_hash = hashlib.sha256(original).hexdigest()
        self.reason = ('NATIVE_PAGE_FRAMES_NOT_APPLICABLE'
                       if source_format not in ['pdf', 'image'] else 'NATIVE_PAGE_FRAMES_UNAVAILABLE')
        self.count = None
        self.frames = {}
        self.seen = set()
        self.sampled = set()
        self.invalid = False
        self.closed = False
        # The producer may still be shutting down after a conversion timeout.
        # Finalization must freeze metadata without waiting on a renderer call.
        self.lock = threading.Lock()

    def opened(self, backend):
        try:
            if not backend.is_valid():
                return
            count = backend.page_count()
            if type(count) is not int or not 0 < count <= 100000:
                return
            with self.lock:
                if self.closed:
                    return
                if self.count is not None:
                    self.invalid = True
                    return
                self.count = count
                self.frames = {page: {'page': page, 'status': 'unavailable', 'reasonCode': 'NATIVE_PAGE_FRAME_UNAVAILABLE'}
                               for page in range(1, count + 1)}
        except Exception:
            pass

    def observe(self, page_backend):
        """Register identity only; a queued page must not materialize any pixels."""
        with self.lock:
            if self.closed or self.invalid or self.count is None:
                return
        try:
            page_no = page_backend.page_no
            with self.lock:
                if self.closed or self.invalid or self.count is None:
                    return
                # The threaded parser yields in completion order, not page order.
                if type(page_no) is not int or not 1 <= page_no <= self.count or page_no in self.seen:
                    self.invalid = True
                    return
                self.seen.add(page_no)
        except Exception:
            with self.lock:
                if not self.closed:
                    self.invalid = True
            return
        try:
            # A bound method stored on its own instance creates a cycle and can
            # retain the native decoder after Docling releases the page. Keep
            # only a weak method; the caller still owns the live page backend.
            render_ref = weakref.WeakMethod(page_backend.get_page_image)

            def observed_get_page_image(*args, **kwargs):
                render = render_ref()
                if render is None:
                    raise RuntimeError('NATIVE_PAGE_FRAME_UNAVAILABLE')
                # Forward the exact original arguments, return object and errors.
                image = render(*args, **kwargs)
                try:
                    scale = kwargs.get('scale', args[0] if args else 1)
                    cropbox = kwargs.get('cropbox', args[1] if len(args) > 1 else None)
                    # Docling preprocessing requests a full page at 1.0 first.
                    # A crop/nondefault request alone cannot authorize creating
                    # a previously absent default RGBA cache for this receipt.
                    if cropbox is None and scale == 1.0:
                        self.capture_image(page_no, render, image)
                except Exception:
                    pass
                return image

            page_backend.get_page_image = observed_get_page_image
        except Exception:
            # Unsupported observation leaves an honest unavailable frame.
            pass

    def capture_image(self, page_no, render, borrowed_image):
        with self.lock:
            if self.closed or self.invalid or page_no in self.sampled:
                return
            self.sampled.add(page_no)
        try:
            page_backend = render.__self__
            if not page_backend.is_valid():
                return
            size = page_backend.get_size()
            if not all(math.isfinite(value) and value > 0 for value in [size.width, size.height]):
                return
            # Keep the original native sampling policy. A resize of another
            # cached scale is not an equivalent receipt of these RGB bytes.
            scale = min(1.0, 4096 / max(size.width, size.height))
            sampled = borrowed_image if scale == 1.0 else render(scale=scale)
            image = sampled.convert('RGB')
            try:
                if not (0 < image.width <= 4096 and 0 < image.height <= 4096):
                    return
                frame = {'page': page_no, 'status': 'captured',
                         'size': {'width': size.width, 'height': size.height},
                         'raster': {'width': image.width, 'height': image.height,
                                    'rgbSha256': hashlib.sha256(image.tobytes()).hexdigest()}}
            finally:
                # convert('RGB') makes our copy; never close the borrowed image.
                image.close()
            with self.lock:
                if not self.closed and not self.invalid:
                    self.frames[page_no] = frame
        except Exception:
            # Receipt failure cannot change conversion or claim a missing page.
            pass

    def snapshot(self):
        with self.lock:
            self.closed = True
            if self.invalid or self.count is None:
                return {'version': 1, 'sourceHash': self.source_hash, 'pageCount': None,
                        'pages': [], 'reasonCode': self.reason}
            return {'version': 1, 'sourceHash': self.source_hash, 'pageCount': self.count,
                    'pages': [self.frames[page] for page in range(1, self.count + 1)]}


def capture_native_page_frames(original, source_format, chosen, option):
    """Observe the converter's actual backend, without opening or traversing another.
    Native ownership is witnessed; model boxes/text and full visual coverage
    remain unverified. This installs no engine, resource, model or network access.
    """
    capture = NativePageFrameCapture(original, source_format)
    if source_format not in ['pdf', 'image']:
        return capture
    backend_type = option.backend
    random_access = backend_type.supports_random_page_access

    class FrameBackend(backend_type):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            capture.opened(self)

        def load_page(self, page_index):
            page_backend = super().load_page(page_index)
            if random_access:
                capture.observe(page_backend)
            return page_backend

        def iter_pages(self):
            for page_backend in super().iter_pages():
                if not random_access:
                    capture.observe(page_backend)
                yield page_backend

    option.backend = FrameBackend
    return capture


class SerializedInferenceModel:
    """Serialize actual model work, including a lazy model's entire iteration."""
    def __init__(self, model, gate):
        self._model = model
        self._gate = gate

    def __getattr__(self, name):
        return getattr(self._model, name)

    def __call__(self, *args, **kwargs):
        with self._gate:
            yield from self._model(*args, **kwargs)


def serial_inference_pipeline(pipeline_type):
    """Use Docling's public pipeline_cls extension, leaving its stages intact.
    Its model executors exhaust list(model(...)) before _emit/queue.put, so no
    downstream queue wait holds this worker-local model execution gate.
    """
    gate = threading.RLock()

    class SerialInferencePipeline(pipeline_type):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            for name in ('layout_model', 'ocr_model', 'table_model'):
                setattr(self, name, SerializedInferenceModel(getattr(self, name), gate))

        def _borrow_model_threads(self):
            # Keep the parent's idle-pool and return/shutdown lifecycle. Every
            # parent pool has max_workers=1; use one for all its stage keys so
            # serial calls also share thread-local inference state. Fresh unused
            # pools have no tasks; a reused set may already contain aliases.
            pools = super()._borrow_model_threads()
            shared = next(iter(pools.values()))
            for executor in set(pools.values()):
                if executor is not shared:
                    executor.shutdown(wait=False, cancel_futures=True)
            return {name: shared for name in pools}

    return SerialInferencePipeline


def finish_artifact(request, payload, conversion_status):
    global measured_artifact_bytes
    measured_artifact_bytes = len(payload)
    if len(payload) > MAX_ARTIFACT:
        raise ValueError('ARTIFACT_LIMIT')
    if len(payload) > request['budget']['scratchBytes']:
        raise ValueError('SCRATCH_LIMIT')
    output = Path.cwd() / 'artifact.json'
    enter_phase(request, 'WRITE')
    with output.open('xb') as handle:
        handle.write(payload)
    usage = resource.getrusage(resource.RUSAGE_SELF)
    cpu_seconds = usage.ru_utime + usage.ru_stime
    if cpu_seconds > request['budget']['cpuSeconds']:
        raise ValueError('CPU_LIMIT')
    emit({'type': 'result', 'protocol': PROTOCOL, 'requestId': request['requestId'], 'sourceHash': request['sourceHash'],
          'profileHash': request['profileHash'], 'inventoryHash': request['inventoryHash'], 'binding': request['binding'],
          'artifactHash': hashlib.sha256(payload).hexdigest(), 'artifactBytes': len(payload),
          'operation': request['operation'], 'cpuSeconds': cpu_seconds, 'conversionStatus': conversion_status,
          'maxRSSBytes': usage.ru_maxrss})


def main():
    global phase, measured_artifact_bytes
    if len(sys.argv) != 1:
        raise ValueError('PROTOCOL_INVALID')
    request = read_request()
    source = Path(__file__).parent / 'source'
    bundle = Path(sys.executable).resolve().parents[2]
    scratch = Path.cwd()
    cpu_soft = max(1, math.floor(request['budget']['cpuSeconds']))
    resource.setrlimit(resource.RLIMIT_CPU, (cpu_soft, min(1100, cpu_soft + 20)))
    resource.setrlimit(resource.RLIMIT_FSIZE, (64 * 1024 * 1024, 64 * 1024 * 1024))
    resource.setrlimit(resource.RLIMIT_NOFILE, (128, 128))
    # Do not run .pth/user-site startup. The exact reviewed site tree is added explicitly.
    sys.path.append(str(bundle / 'runtime/lib/python3.12/site-packages'))
    def watch_parent():
        while True:
            time.sleep(0.25)
            if os.getppid() != request['parentPid']:
                os._exit(72)
    threading.Thread(target=watch_parent, daemon=True).start()
    if sys.version_info[:3] != (3, 12, 13):
        raise ValueError('RUNTIME_MISMATCH')
    if source.stat().st_size != request['sourceBytes'] or hashlib.sha256(source.read_bytes()).hexdigest() != request['sourceHash']:
        raise ValueError('SOURCE_HASH_MISMATCH')
    if hashlib.sha256((bundle / 'inventory.json').read_bytes()).hexdigest() != request['inventoryHash']:
        raise ValueError('RUNTIME_MISMATCH')
    denials = isolate_check(bundle, source, scratch)
    emit({'type': 'hello', 'protocol': PROTOCOL, 'requestId': request['requestId'], 'profileHash': request['profileHash'], 'inventoryHash': request['inventoryHash'], 'operation': request['operation'], 'python': '3.12.13', 'denials': denials})
    phase = 'IMPORT'
    enter_phase(request, 'IMPORT')
    if request['operation'] == 'syntax':
        emit({'type': 'progress', 'requestId': request['requestId'], 'stage': 'parse'})
        packet = syntax_packet(source.read_bytes(), request['language'], request)
        phase = 'SERIALIZE'
        enter_phase(request, 'SERIALIZE')
        payload = json.dumps(packet, separators=(',', ':')).encode('utf8')
        finish_artifact(request, payload, 'partial_success' if packet['hasError'] else 'success')
        return
    from importlib.metadata import version
    if version('docling') != '2.142.1' or version('onnxruntime') != '1.31.0':
        raise ValueError('RUNTIME_MISMATCH')
    import torch
    torch.set_num_threads(2)
    torch.set_num_interop_threads(1)
    from docling.document_converter import DocumentConverter, PdfFormatOption, ImageFormatOption
    from docling.datamodel.pipeline_options import PdfPipelineOptions, RapidOcrOptions, OcrMode, TableFormerMode
    from docling.datamodel.accelerator_options import AcceleratorOptions, AcceleratorDevice
    from docling.datamodel.base_models import InputFormat, DocumentStream
    from docling.datamodel.backend_options import ThreadedDoclingParseBackendOptions
    from docling.pipeline.standard_pdf_pipeline import StandardPdfPipeline
    from io import BytesIO
    phase = 'CONFIGURE'
    enter_phase(request, 'CONFIGURE')
    models = bundle / 'models'
    ocr_models = bundle / 'runtime/lib/python3.12/site-packages/rapidocr/models'
    ocr = RapidOcrOptions(backend='onnxruntime', lang=['ch'], model_size='small', mode=OcrMode.PDF_AWARE_LAYOUT_REGIONS if request['format'] == 'pdf' else OcrMode.FULL_PAGE,
                         det_model_path=str(ocr_models / 'PP-OCRv6_det_small.onnx'),
                         cls_model_path=str(ocr_models / 'ch_ppocr_mobile_v2.0_cls_mobile.onnx'),
                         rec_model_path=str(ocr_models / 'PP-OCRv6_rec_small.onnx'), print_verbose=False,
                         rapidocr_params={'EngineConfig.onnxruntime.intra_op_num_threads': 2,
                                          'EngineConfig.onnxruntime.inter_op_num_threads': 1})
    # Each stage otherwise buffers 100 pages independently. Keep one waiting
    # page per queue with upstream backpressure; retain every input page and
    # the unchanged process resource limits. Layout uses
    # independent per-page eval-mode inference; batch one bounds its tensor
    # working set. OCR/table batches and all model/threshold/scale values stay.
    options = PdfPipelineOptions(artifacts_path=models, do_ocr=True, do_table_structure=True, generate_parsed_pages=True, queue_max_size=1, layout_batch_size=1,
                                 enable_remote_services=False, allow_external_plugins=False, ocr_options=ocr,
                                 accelerator_options=AcceleratorOptions(device=AcceleratorDevice.CPU, num_threads=2))
    options.layout_options.model_spec.revision = '8f39ad3c0b4c58e9c2d2c84a38465abf757272d8'
    options.table_structure_options.mode = TableFormerMode.ACCURATE
    options.table_structure_options.do_cell_matching = True
    pipeline_cls = serial_inference_pipeline(StandardPdfPipeline)
    formats = {'pdf': InputFormat.PDF, 'docx': InputFormat.DOCX, 'pptx': InputFormat.PPTX, 'image': InputFormat.IMAGE, 'md': InputFormat.MD, 'html': InputFormat.HTML}
    chosen = formats[request['format']]
    converter = DocumentConverter(allowed_formats=[chosen], format_options={
        # Native decoded results are buffered before the first Python queue.
        # Bound that prefetch independently; keep all native decoding/rendering
        # defaults, including the original scale and memory-release policy.
        InputFormat.PDF: PdfFormatOption(pipeline_cls=pipeline_cls, pipeline_options=options, backend_options=ThreadedDoclingParseBackendOptions(max_concurrent_results=1)),
        InputFormat.IMAGE: ImageFormatOption(pipeline_cls=pipeline_cls, pipeline_options=options)})
    emit({'type': 'progress', 'requestId': request['requestId'], 'stage': 'parse'})
    extension = 'png' if request['format'] == 'image' else request['format']
    phase = 'CONVERT'
    original = source.read_bytes()
    # This phase installs the observer only. Rendering and hashing now happen
    # inside CONVERT when the pipeline requests the same native page images.
    enter_phase(request, 'NATIVE_FRAMES')
    page_frame_capture = capture_native_page_frames(original, request['format'], chosen, converter.format_to_options[chosen])
    enter_phase(request, 'CONVERT')
    result = converter.convert(DocumentStream(name='source.' + extension, stream=BytesIO(original)), max_file_size=64 * 1024 * 1024, raises_on_error=False)
    if result.document is None or result.status.value not in ['success', 'partial_success']:
        raise ValueError('DOCUMENT_PARSE_FAILED')
    phase = 'SERIALIZE'
    enter_phase(request, 'SERIALIZE')
    conversion_status = result.status.value
    input_page_frames = page_frame_capture.snapshot()
    payload = json.dumps({'format': 'docling-native-v2', 'documentJson': result.document.model_dump_json(), 'inputPageCount': result.input.page_count, 'pagesJson': [page.model_dump_json() for page in result.pages], 'inputPageFrames': input_page_frames}, separators=(',', ':')).encode('utf8')
    # Conversion state is no longer needed. Release its image/model graph
    # before compressing the complete original serialization.
    del page_frame_capture
    del input_page_frames
    del result
    del converter
    gc.collect()
    enter_phase(request, 'COMPRESS')
    payload = compress_docling_artifact(payload)
    finish_artifact(request, payload, conversion_status)


if __name__ == '__main__':
    try:
        main()
    except BaseException as error:
        allowed = {'PROTOCOL_INVALID', 'INPUT_LIMIT', 'PARENT_MISMATCH', 'RUNTIME_MISMATCH', 'SOURCE_HASH_MISMATCH', 'ISOLATION_FAILED', 'DOCUMENT_PARSE_FAILED', 'ARTIFACT_LIMIT', 'CPU_LIMIT', 'SCRATCH_LIMIT', 'DOCUMENT_CODE_ENCODING_UNAVAILABLE', 'DOCUMENT_GRAMMAR_UNAVAILABLE', 'DOCUMENT_CST_NODE_LIMIT'}
        code = str(error) if isinstance(error, ValueError) and str(error) in allowed else 'DOCUMENT_WORKER_FAILED'
        error_type = type(error).__name__ if type(error).__name__ in {'ImportError', 'ModuleNotFoundError', 'PermissionError', 'ValueError', 'RuntimeError', 'OSError', 'TypeError', 'KeyError', 'AttributeError'} else 'OtherError'
        measurement = {'artifactBytes': measured_artifact_bytes} if code == 'ARTIFACT_LIMIT' and phase == 'SERIALIZE' and isinstance(measured_artifact_bytes, int) else {}
        if code == 'ARTIFACT_LIMIT' and phase == 'SERIALIZE' and isinstance(measured_expanded_artifact_bytes, int):
            measurement['expandedArtifactBytes'] = measured_expanded_artifact_bytes
        emit({'type': 'error', 'protocol': PROTOCOL, 'code': code, 'stage': phase, 'errorType': error_type, **measurement})
        sys.exit(1)
