"""Read the main body of a verified Word document without extracting attachments."""
from xml.etree import ElementTree as ET
from zipfile import BadZipFile, ZipFile
import zlib

from opendirector.domain.creation.contract_messages import contract_text
from opendirector.domain.projects import ProjectError
from opendirector.media.office_xml import read_xml_part


W = '{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'
TYPES = '{http://schemas.openxmlformats.org/package/2006/content-types}'
MAIN = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml'
DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
DOCX_MAX_BYTES = 8 * 1024 * 1024
BREAKS = {W + 'br': '\n', W + 'cr': '\n', W + 'tab': '\t'}


def _paragraph(paragraph):
    for child in paragraph:
        runs = child.findall(W + 'r') if child.tag == W + 'hyperlink' else (child,)
        for run in runs:
            if run.tag == W + 'r':
                for item in run:
                    yield (item.text or '') if item.tag == W + 't' else BREAKS.get(item.tag, '')


def read_docx(stream, size):
    if size > DOCX_MAX_BYTES:
        raise ProjectError(contract_text('docx_size_limit'), 413, code='docx_size_limit')
    try:
        with ZipFile(stream) as package:
            if len(package.infolist()) != len(set(package.namelist())):
                raise ValueError('Ambiguous DOCX parts')
            types = read_xml_part(package, '[Content_Types].xml', 256 * 1024, 'docx_size_limit')
            if types.tag != TYPES + 'Types' or not any(
                    item.get('PartName') == '/word/document.xml' and item.get('ContentType') == MAIN
                    for item in types.findall(TYPES + 'Override')):
                raise ValueError('Missing DOCX content type')
            root = read_xml_part(package, 'word/document.xml', 4 * 1024 * 1024, 'docx_size_limit')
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
