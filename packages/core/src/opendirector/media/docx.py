"""Read the main body of a verified Word document without extracting attachments."""
import json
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


def _paragraphs(parent):
    return '\n'.join(''.join(_paragraph(p)) for p in parent.findall(W + 'p'))


def _table_rows(table):
    unsupported = {W + name for name in ('gridSpan', 'vMerge', 'hMerge', 'gridBefore', 'gridAfter', 'sdt', 'customXml')}
    if table.find('.//' + W + 'tbl') is not None or any(node.tag in unsupported for node in table.iter()):
        return None
    rows = [[_paragraphs(cell) for cell in row.findall(W + 'tc')] for row in table.findall(W + 'tr')]
    return rows if rows and all(rows) else None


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

    text = _paragraphs(body)
    tables = []
    paragraphs = 0
    for block in body:
        if block.tag == W + 'p':
            paragraphs += 1
        elif block.tag == W + 'tbl':
            tables.append({'afterParagraph': paragraphs, 'rows': _table_rows(block)})
    if not text.strip() and not any(cell.strip() for table in tables for row in table['rows'] or [] for cell in row):
        raise ProjectError(contract_text('docx_empty'), 422, code='docx_empty')
    result = {'text': text, 'skippedTables': sum(table['rows'] is None for table in tables)}
    if tables:
        result['tables'] = tables
    output = json.dumps(result, ensure_ascii=False) if tables else text
    if len(output.encode('utf-8')) > 65536:
        raise ProjectError(contract_text('docx_text_limit'), 413, code='docx_text_limit')
    return result
