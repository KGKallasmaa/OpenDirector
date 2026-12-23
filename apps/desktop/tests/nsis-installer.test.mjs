import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const desktopDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const packageJson = JSON.parse(readFileSync(join(desktopDir, 'package.json'), 'utf8'));
const includePath = 'installer/windows/installer.nsh';

const expectedNsisOptions = {
  differentialPackage: false,
  artifactName: 'OpenDirector-v${version}-win-${arch}-unsigned.${ext}',
  deleteAppDataOnUninstall: false,
  oneClick: false,
  perMachine: false,
  allowElevation: false,
  allowToChangeInstallationDirectory: true,
};

// Default electron-builder NSIS installerLanguages is every bundled language.
const bundledLanguageIds = [
  1033, 1031, 1036, 3082, 2052, 1028, 1041, 1042, 1040, 1043, 1030, 1053,
  1044, 1035, 1049, 2070, 1046, 1045, 1058, 1029, 1051, 1038, 1025, 1055,
  1054, 1066,
];

function readInclude() {
  const path = join(desktopDir, includePath);
  assert.ok(existsSync(path), `missing ${includePath}`);
  return readFileSync(path, 'utf8');
}

function macroBody(source, name) {
  const match = source.match(new RegExp(`!macro\\s+${name}\\b([\\s\\S]*?)!macroend`));
  assert.ok(match, `missing macro ${name}`);
  return match[1];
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

test('desktop NSIS build includes the stage-aware installer script and keeps existing options', () => {
  const nsis = packageJson.build?.nsis;
  assert.ok(nsis, 'build.nsis configuration is missing');
  assert.equal(nsis.include, includePath);
  for (const [key, value] of Object.entries(expectedNsisOptions)) {
    assert.equal(nsis[key], value, `build.nsis.${key} changed`);
  }
  assert.ok(existsSync(join(desktopDir, includePath)), `missing ${includePath}`);
});

test('NSIS include hides the native progress bar and reports localized stages through one label', () => {
  const source = readInclude();

  assert.match(source, /^!ifndef BUILD_UNINSTALLER\b/m);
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

  const strings = effectiveStageStrings(source);
  assert.deepEqual([...strings.keys()].sort(), [
    'odStageExtract',
    'odStageFinalize',
    'odStageOverwrite',
    'odStagePreparing',
  ]);
  for (const [name, translations] of strings) {
    assert.deepEqual([...translations.keys()].sort((a, b) => a - b), [...bundledLanguageIds].sort((a, b) => a - b), `${name} language coverage`);
    for (const [langId, text] of translations) {
      assert.ok(text.trim().length > 0, `${name} ${langId} is empty`);
      assert.doesNotMatch(text, /%|percent|百分比/i, `${name} ${langId} shows a percentage: ${text}`);
    }
    assert.match(translations.get(1033), /[A-Za-z]/, `${name} en-US text`);
    assert.match(translations.get(2052), /[\u4e00-\u9fff]/, `${name} zh-CN text`);
    assert.notEqual(translations.get(2052), translations.get(1033), `${name} zh-CN must be translated`);
  }
  for (const name of ['odStageOverwrite', 'odStageExtract']) {
    assert.match(strings.get(name).get(1033), /retr/i, `${name} en-US retry hint`);
    assert.match(strings.get(name).get(2052), /重试/, `${name} zh-CN retry hint`);
  }
});

test('NSIS include covers overwrite passes, final stage hooks, and uninstall error handling', () => {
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
