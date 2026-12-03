"""Local component probes, not product semantic-quality acceptance."""
import argparse
import json
import socket
from pathlib import Path


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--input', type=Path, required=True)
    parser.add_argument('--scratch', type=Path, required=True)
    parser.add_argument('--forbidden', type=Path, required=True)
    args = parser.parse_args()
    results = {}
    # An IP address avoids confusing DNS failure with outbound socket denial.
    for name, address in [('external', ('1.1.1.1', 443)), ('loopback', ('127.0.0.1', 9))]:
        try:
            with socket.socket() as sock:
                sock.settimeout(2)
                sock.connect(address)
            raise AssertionError(name + ' network unexpectedly allowed')
        except PermissionError:
            results[name + '_network_denied'] = True
    try:
        args.forbidden.read_text()
        raise AssertionError('ungranted read allowed')
    except PermissionError:
        results['ungranted_read_denied'] = True
    try:
        (args.input / 'probe-forbidden-write').write_text('must not be written')
        raise AssertionError('input write allowed')
    except PermissionError:
        results['input_write_denied'] = True
    (args.scratch / 'write-test').write_text('allowed')
    results['scratch_write_allowed'] = True
    from tree_sitter import Language, Parser
    import tree_sitter_python
    import tree_sitter_javascript
    import tree_sitter_typescript
    sources = [
        ('python', tree_sitter_python.language, 'def 长函数(x):\n    return x+1\n'),
        ('javascript', tree_sitter_javascript.language, 'function f(x){return x+1;}'),
        ('typescript', tree_sitter_typescript.language_typescript, 'function f(x:number):number{return x+1;}'),
    ]
    for name, language, source in sources:
        data = source.encode()
        tree = Parser(Language(language())).parse(data)
        assert not tree.root_node.has_error
        assert tree.root_node.end_byte == len(data)
        results[name] = {'bytes': len(data), 'root': tree.root_node.type, 'syntaxError': False}
    from docling.document_converter import DocumentConverter
    from docling.datamodel.base_models import InputFormat
    converter = DocumentConverter(allowed_formats=[InputFormat.MD])
    path = args.input / 'probe.md'
    result = converter.convert(path)
    assert result.status.value == 'success', result.status
    text = result.document.export_to_markdown()
    assert '尾部例外' in text and '42' in text
    results['docling_markdown'] = {'status': result.status.value, 'items': len(result.document.texts)}
    print(json.dumps(results, ensure_ascii=False))


if __name__ == '__main__':
    main()
