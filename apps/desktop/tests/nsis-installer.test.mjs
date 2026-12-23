import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const desktopDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const packageJson = JSON.parse(readFileSync(join(desktopDir, 'package.json'), 'utf8'));
const includePath = 'installer/windows/installer.nsh';
const extractStageIncludePath = 'installer/windows/extract-stage.nsh';

const expectedNsisOptions = {
  differentialPackage: false,
  artifactName: 'OpenDirector-v${version}-win-${arch}-unsigned.${ext}',
  deleteAppDataOnUninstall: false,
  oneClick: false,
  perMachine: false,
  allowElevation: false,
  allowToChangeInstallationDirectory: true,
};

const bundledLanguageIds = [
  1033, 1031, 1036, 3082, 2052, 1028, 1041, 1042, 1040, 1043, 1030, 1053,
  1044, 1035, 1049, 2070, 1046, 1045, 1058, 1029, 1051, 1038, 1025, 1055,
  1054, 1066,
];

function readInclude(relativePath = includePath) {
  const path = join(desktopDir, relativePath);
  assert.ok(existsSync(path), `missing ${relativePath}`);
  return readFileSync(path, 'utf8');
}

function macroBody(source, name) {
  const match = source.match(new RegExp(`!macro\\s+${name}\\b([\\s\\S]*?)!macroend`));
  assert.ok(match, `missing macro ${name}`);
  return match[1];
}

function assertNoCommentLines(source, label) {
  assert.doesNotMatch(source, /^\s*[;#]/m, `${label} contains comment lines`);
}

function effectiveStageStrings(source) {
  const strings = new Map();
  const add = (name, langId, text) => {
    if (!strings.has(name)) strings.set(name, new Map());
    assert.ok(!strings.get(name).has(langId), `${name} has duplicate language ${langId}`);
    strings.get(name).set(langId, text);
  };

  const fallbackBody = macroBody(source, 'odLangStringNonChinese');
  const fallbackLanguageIds = [...fallbackBody.matchAll(/^\s*LangString\s+\$\{NAME\}\s+(\d+)\s+"\$\{TEXT\}"\s*$/gm)]
    .map(match => Number(match[1]));
  assert.ok(fallbackLanguageIds.length > 0, 'fallback LangString template is missing');

  for (const match of source.matchAll(/!insertmacro\s+odLangStringNonChinese\s+(\w+)\s+"([^"]*)"/g)) {
    for (const langId of fallbackLanguageIds) add(match[1], langId, match[2]);
  }
  for (const match of source.matchAll(/^\s*LangString\s+(odStage\w+)\s+(\d+)\s+"([^"]*)"\s*$/gm)) {
    add(match[1], Number(match[2]), match[3]);
  }
  return strings;
}

test('desktop NSIS build includes the stage-aware installer scripts and keeps existing options', () => {
  const nsis = packageJson.build?.nsis;
  assert.ok(nsis, 'build.nsis configuration is missing');
  assert.equal(nsis.include, includePath);
  for (const [key, value] of Object.entries(expectedNsisOptions)) {
    assert.equal(nsis[key], value, `build.nsis.${key} changed`);
  }
  assert.ok(existsSync(join(desktopDir, includePath)), `missing ${includePath}`);
  assert.ok(existsSync(join(desktopDir, extractStageIncludePath)), `missing ${extractStageIncludePath}`);
});

test('NSIS include hides the native progress bar and reports distinct localized stages through one label', () => {
  const source = readInclude();
  assertNoCommentLines(source, includePath);

  assert.match(source, /^!ifndef BUILD_UNINSTALLER\b/m);
  assert.ok(source.trimEnd().endsWith('!endif'));
  assert.match(source, /!addincludedir\s+"\$\{__FILEDIR__\}"/);
  assert.doesNotMatch(source, /!include\s+"[^"]*[\\/]extract-stage\.nsh"/);
  assert.doesNotMatch(source, /\$\{[^}]+\}\/extract-stage\.nsh/);
  assert.doesNotMatch(source, /OD_INCLUDE_DIR/);
  assert.match(source, /!include\s+"getProcessInfo\.nsh"/);
  assert.match(source, /Var\s+\/GLOBAL\s+pid\b/);

  const checkAppRunning = macroBody(source, 'customCheckAppRunning');
  const checkParts = [
    '!include "extract-stage.nsh"',
    '!insertmacro IS_POWERSHELL_AVAILABLE',
    '!insertmacro _CHECK_APP_RUNNING',
  ];
  let checkCursor = -1;
  for (const part of checkParts) {
    const index = checkAppRunning.indexOf(part, checkCursor + 1);
    assert.ok(index > checkCursor, `customCheckAppRunning missing or out of order: ${part}`);
    checkCursor = index;
  }

  assert.match(source, /!macro\s+customPageAfterChangeDir\b/);
  assert.match(source, /!define\s+MUI_PAGE_CUSTOMFUNCTION_SHOW\s+odInstFilesShow\b/);
  assert.match(source, /GetDlgItem\s+\$1\s+\$0\s+1004\b/);
  assert.match(source, /ShowWindow\s+\$1\s+\$\{SW_HIDE\}/);
  assert.match(source, /GetDlgItem\s+\$1\s+\$0\s+1006\b/);
  assert.match(source, /SendMessage\s+\$1\s+\$\{WM_SETTEXT\}\s+0\s+"STR:\$\(\$\{STAGE\}\)"/);
  assert.doesNotMatch(source, /SendMessage[^\n]*1004/);
  assert.match(source, /\$\{IfNot\}\s+\$\{Silent\}/);

  const show = macroBody(source, 'customPageAfterChangeDir');
  assert.match(show, /\$\{isUpdated\}/);
  assert.match(show, /ReadRegStr\s+\$1\s+SHELL_CONTEXT\s+"\$\{INSTALL_REGISTRY_KEY\}"\s+InstallLocation/);
  assert.match(show, /\$\{FileExists\}\s+"\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}"/);
  assert.match(show, /!\insertmacro\s+odSetStage\s+odStageOverwrite\b/);
  assert.match(show, /!\insertmacro\s+odSetStage\s+odStagePreparing\b/);

  const retryStage = macroBody(source, 'odSetRetryStage');
  assert.match(retryStage, /Push \$0[\s\S]*Push \$1[\s\S]*Push \$2/);
  assert.match(retryStage, /IntOp\s+\$2\s+\$R1\s+\+\s+1/);
  assert.match(retryStage, /SendMessage\s+\$1\s+\$\{WM_SETTEXT\}\s+0\s+"STR:\$\(odStageRetryPrefix\)\$2\$\(odStageRetrySuffix\)"/);
  assert.match(retryStage, /Pop \$2[\s\S]*Pop \$1[\s\S]*Pop \$0/);
  assert.doesNotMatch(retryStage, /\b(?:StrCpy|IntOp)\s+\$R1\b/);
  assert.match(retryStage, /\$\{IfNot\}\s+\$\{Silent\}/);

  const strings = effectiveStageStrings(source);
  assert.deepEqual([...strings.keys()].sort(), [
    'odStageCopy',
    'odStageExtract',
    'odStageFinalize',
    'odStageOverwrite',
    'odStageOverwriteFiles',
    'odStagePreparing',
    'odStageRetryLimit',
    'odStageRetryPrefix',
    'odStageRetrySuffix',
  ]);
  for (const [name, translations] of strings) {
    assert.deepEqual([...translations.keys()].sort((a, b) => a - b), [...bundledLanguageIds].sort((a, b) => a - b), `${name} language coverage`);
    for (const [langId, text] of translations) {
      assert.ok(text.trim().length > 0, `${name} ${langId} is empty`);
      assert.doesNotMatch(text, /%|percent|百分比/i, `${name} ${langId} shows a percentage: ${text}`);
    }
    if (name === 'odStageRetrySuffix') {
      assert.match(translations.get(1033), /\/5/);
    } else {
      assert.match(translations.get(1033), /[A-Za-z]/, `${name} en-US text`);
    }
    assert.match(translations.get(2052), /[\u4e00-\u9fff]/, `${name} zh-CN text`);
    assert.notEqual(translations.get(2052), translations.get(1033), `${name} zh-CN must be translated`);
  }

  for (const name of ['odStagePreparing', 'odStageOverwrite', 'odStageExtract', 'odStageCopy', 'odStageFinalize']) {
    for (const langId of [1033, 2052]) {
      assert.doesNotMatch(strings.get(name).get(langId), /retr|重试/i, `${name} ${langId} must not contain retry wording`);
    }
  }

  assert.match(strings.get('odStageRetryPrefix').get(1033) + '2' + strings.get('odStageRetrySuffix').get(1033), /attempt 2\/5/i);
  assert.match(strings.get('odStageRetryPrefix').get(2052) + '2' + strings.get('odStageRetrySuffix').get(2052), /第 2\/5 次/);
  assert.match(strings.get('odStageRetryPrefix').get(1033), /retry/i);
  assert.match(strings.get('odStageRetryPrefix').get(2052), /重试/);
  assert.match(strings.get('odStageRetryLimit').get(1033), /could not/i);
  assert.match(strings.get('odStageRetryLimit').get(2052), /无法/);
});

test('real extraction and copy branch overrides update stages for normal, retry, limit, and fallback paths', () => {
  const override = readInclude(extractStageIncludePath);
  assertNoCommentLines(override, extractStageIncludePath);
  assert.match(override, /^!ifndef BUILD_UNINSTALLER\b/m);
  assert.ok(override.trimEnd().endsWith('!endif'));
  assert.match(override, /!macroundef\s+extractUsing7za\b/);
  assert.match(override, /!macro\s+extractUsing7za\s+FILE\b/);

  const body = macroBody(override, 'extractUsing7za');
  const sequence = [
    'Push $OUTDIR',
    'CreateDirectory "$PLUGINSDIR\\7z-out"',
    'ClearErrors',
    'SetOutPath "$PLUGINSDIR\\7z-out"',
    '!insertmacro odSetStage odStageExtract',
    'Nsis7z::Extract "${FILE}"',
    'Pop $R0',
    'SetOutPath $R0',
    '!insertmacro odSetStage odStageCopy',
    'StrCpy $R1 0',
    'LoopExtract7za:',
    'IntOp $R1 $R1 + 1',
    'CopyFiles /SILENT "$PLUGINSDIR\\7z-out\\*" $OUTDIR',
    'IfErrors 0 DoneExtract7za',
    'DetailPrint `Can\'t modify "${PRODUCT_NAME}"\'s files.`',
    '${if} $R1 < 5',
    '!insertmacro odSetRetryStage',
    'Goto RetryExtract7za',
    '${else}',
    '!insertmacro odSetStage odStageRetryLimit',
    'MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDRETRY IDCANCEL AbortExtract7za',
    '${endIf}',
    '!insertmacro odSetStage odStageOverwriteFiles',
    'RMDir /r "$PLUGINSDIR\\7z-out"',
    'Nsis7z::Extract "${FILE}"',
    'Goto DoneExtract7za',
    'AbortExtract7za:',
    'Quit',
    'RetryExtract7za:',
    'Sleep 1000',
    'Goto LoopExtract7za',
    'DoneExtract7za:',
  ];
  let cursor = -1;
  for (const part of sequence) {
    const index = body.indexOf(part, cursor + 1);
    assert.ok(index > cursor, `extractUsing7za missing or out of order: ${part}`);
    cursor = index;
  }

  assert.equal(body.match(/Nsis7z::Extract "\$\{FILE\}"/g)?.length, 2);
  const loop = body.slice(body.indexOf('LoopExtract7za:'));
  assert.doesNotMatch(loop, /odStageExtract\b/);
  assert.doesNotMatch(loop, /odStageCopy\b/);
  const retrySleep = body.slice(body.indexOf('RetryExtract7za:'), body.indexOf('DoneExtract7za:'));
  assert.doesNotMatch(retrySleep, /odSetStage|odStage/);
});

test('NSIS include covers overwrite passes, final stage hooks, and preserved uninstall error handling', () => {
  const source = readInclude();

  const uninstallCheck = macroBody(source, 'customUnInstallCheck');
  assert.ok(uninstallCheck.indexOf('odCheckUninstallResult') !== -1);
  assert.ok(uninstallCheck.indexOf('odCheckUninstallResult') < uninstallCheck.indexOf('odStageExtract'));
  assert.match(uninstallCheck, /\$\{If\}\s+\$installMode\s+!=\s+"all"/);
  assert.match(uninstallCheck, /!\insertmacro\s+odSetStage\s+odStageExtract\b/);

  const currentUserCheck = macroBody(source, 'customUnInstallCheckCurrentUser');
  assert.ok(currentUserCheck.indexOf('odCheckUninstallResult') !== -1);
  assert.ok(currentUserCheck.indexOf('odCheckUninstallResult') < currentUserCheck.indexOf('odStageExtract'));
  assert.match(currentUserCheck, /!\insertmacro\s+odSetStage\s+odStageExtract\b/);

  for (const arch of ['x64', 'arm64', 'ia32']) {
    const filesHook = macroBody(source, `customFiles_${arch}`);
    assert.match(filesHook, /!\insertmacro\s+odSetStage\s+odStageFinalize\b/, `customFiles_${arch} finalize stage`);
  }

  const uninstallResult = macroBody(source, 'odCheckUninstallResult');
  assert.match(uninstallResult, /IfErrors 0 \+3/);
  assert.match(uninstallResult, /DetailPrint `Uninstall was not successful\. Not able to launch uninstaller!`/);
  assert.match(uninstallResult, /DetailPrint `Uninstall was not successful\. Uninstaller error code: \$R0\.`/);
  assert.match(uninstallResult, /MessageBox MB_OK\|MB_ICONEXCLAMATION "\$\(uninstallFailed\): \$R0"/);
  assert.match(uninstallResult, /SetErrorLevel 2/);
  assert.match(uninstallResult, /\bQuit\b/);
});
