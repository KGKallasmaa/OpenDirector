"""Read the main body of a verified Word document without extracting attachments."""
from xml.etree import ElementTree as ET
from zipfile import BadZipFile, ZIP_DEFLATED, ZIP_STORED, ZipFile
import zlib

from opendirector.domain.creation.contract_messages import contract_text
from opendirector.domain.projects import ProjectError


W = '{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'
TYPES = '{http://schemas.openxmlformats.org/package/2006/content-types}'
MAIN = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml'
BREAKS = {W + 'br': '\n', W + 'cr': '\n', W + 'tab': '\t'}


class _DocumentTree(ET.TreeBuilder):
    def doctype(self, name, pubid, system):
        raise ValueError('Unexpected DTD')


def _part(package, name, limit):
    entry = package.getinfo(name)
    if entry.file_size > limit:
        raise ProjectError(contract_text('docx_size_limit'), 413, code='docx_size_limit')
    if entry.compress_type not in (ZIP_STORED, ZIP_DEFLATED) or entry.flag_bits & 1:
        raise ValueError('Unsupported ZIP entry')
    return ET.fromstring(package.read(entry), parser=ET.XMLParser(target=_DocumentTree()))


def _paragraph(paragraph):
    for child in paragraph:
        runs = child.findall(W + 'r') if child.tag == W + 'hyperlink' else (child,)
        for run in runs:
            if run.tag == W + 'r':
                for item in run:
                    yield (item.text or '') if item.tag == W + 't' else BREAKS.get(item.tag, '')


def read_docx(stream, size):
    if size > 8 * 1024 * 1024:
        raise ProjectError(contract_text('docx_size_limit'), 413, code='docx_size_limit')
    try:
        with ZipFile(stream) as package:
            if len(package.infolist()) != len(set(package.namelist())):
                raise ValueError('Ambiguous DOCX parts')
            types = _part(package, '[Content_Types].xml', 256 * 1024)
            if types.tag != TYPES + 'Types' or not any(
                    item.get('PartName') == '/word/document.xml' and item.get('ContentType') == MAIN
                    for item in types.findall(TYPES + 'Override')):
                raise ValueError('Missing DOCX content type')
            root = _part(package, 'word/document.xml', 4 * 1024 * 1024)
            body = root.find(W + 'body')
            if root.tag != W + 'document' or body is None:
                raise ValueError('Missing document body')
    except (BadZipFile, EOFError, ValueError, LookupError, NotImplementedError,
            ET.ParseError, zlib.error) as error:
        raise ProjectError(contract_text('docx_invalid'), 422, code='docx_invalid') from error

    text = '\n'.join(''.join(_paragraph(p)) for p in body.findall(W + 'p'))
    if not text.strip():
        raise ProjectError(contract_text('docx_empty'), 422, code='docx_empty')
    if len(text.encode('utf-8')) > 65536:
        raise ProjectError(contract_text('docx_text_limit'), 413, code='docx_text_limit')
    return {'text': text, 'skippedTables': len(body.findall(W + 'tbl'))}
