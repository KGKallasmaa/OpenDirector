import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";

registerHooks({
  load(url, context, nextLoad) {
    const rawMatch = /^(file:.*\.(?:css|js))\?raw$/.exec(url);
    if (rawMatch) {
      const source = readFileSync(fileURLToPath(rawMatch[1]), "utf8");
      return {
        format: "module",
        source: `export default ${JSON.stringify(source)};`,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const { buildWebMotionSrcdoc } = await import(
  "../../../apps/web/src/features/motion/motionWebSrcdoc.ts"
);

function withWindow<T>(
  location: { protocol: string; origin: string } | undefined,
  run: () => T,
): T {
  const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, "window");
  const previousWindow = (globalThis as { window?: unknown }).window;
  if (location === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    (globalThis as { window?: unknown }).window = { location };
  }
  try {
    return run();
  } finally {
    if (hadWindow) {
      (globalThis as { window?: unknown }).window = previousWindow;
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
  }
}

function build(script = ""): string {
  return buildWebMotionSrcdoc({
    web: {
      version: 1,
      baseWidth: 640,
      baseHeight: 360,
      theme: { background: "#000000", accentColor: "#FFFFFF", textColor: "#FFFFFF" },
      html: '<h1 data-clip-id="title" data-track="text" data-start="0">中文测试</h1>',
      css: "",
      script,
      overrides: {},
    },
    duration: 1,
    fps: 10,
  });
}

test("Studio srcdoc embeds the bundled Noto CJK font and exposes runtime errors without unresolved placeholders", () => {
  const srcdoc = build();
  assert.match(srcdoc, /font-family:\s*"Noto Sans CJK SC"/);
  assert.match(srcdoc, /url\("\/fonts\/NotoSansCJKsc-Regular\.otf"\)\s*format\("opentype"\)/);
  assert.match(
    srcdoc,
    /unicode-range:\s*U\+2E80-2EFF, U\+2F00-2FDF, U\+3000-303F, U\+3040-309F, U\+30A0-30FF, U\+3100-312F, U\+3130-318F, U\+31A0-31BF, U\+31C0-31EF, U\+31F0-31FF, U\+3200-32FF, U\+3300-33FF, U\+3400-4DBF, U\+4E00-9FFF, U\+A960-A97F, U\+AC00-D7AF, U\+D7B0-D7FF, U\+F900-FAFF, U\+FE30-FE4F, U\+FF00-FFEF, U\+20000-2FA1F;/,
  );
  assert.doesNotMatch(srcdoc, /__NOTO_FONT_URL__/);
  assert.doesNotMatch(srcdoc, /__PIXEL_FONT_URL__/);
  assert.match(srcdoc, /"PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC"/);
  assert.match(srcdoc, /"Noto Sans CJK SC", "SF Pro Display"/);
  assert.match(srcdoc, /getRuntimeErrors/);
});

test("Studio srcdoc allows desktop custom-scheme origin for base, CSP, fonts and THREE assets", () => {
  const srcdoc = withWindow(
    { protocol: "opendirector:", origin: "opendirector://app" },
    () => build("const scene = new THREE.Scene();"),
  );
  assert.match(srcdoc, /<base href="opendirector:\/\/app\/" \/>/);
  assert.match(
    srcdoc,
    /Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' opendirector:\/\/app;/,
  );
  assert.match(srcdoc, /font-src data: opendirector:\/\/app;/);
  assert.match(srcdoc, /img-src blob: data: opendirector:\/\/app;/);
  assert.match(srcdoc, /media-src blob: data: opendirector:\/\/app;/);
  assert.match(srcdoc, /url\("opendirector:\/\/app\/fonts\/NotoSansCJKsc-Regular\.otf"\)/);
  assert.match(srcdoc, /url\("opendirector:\/\/app\/fonts\/fusion-pixel-12px-proportional-zh_hans\.woff2"\)/);
  assert.match(srcdoc, /<script src="opendirector:\/\/app\/assets\/motion-templates\/three\.min\.js"><\/script>/);
  assert.match(srcdoc, /"parentOrigin":"opendirector:\/\/app"/);
});

test("Studio srcdoc keeps file and opaque locations origin-free", () => {
  for (const location of [
    { protocol: "file:", origin: "null" },
    { protocol: "file:", origin: "" },
    { protocol: "https:", origin: "null" },
    { protocol: "https:", origin: "https://evil.example/path" },
  ]) {
    const srcdoc = withWindow(location, () => build("const scene = new THREE.Scene();"));
    assert.doesNotMatch(srcdoc, /<base /);
    assert.match(srcdoc, /font-src data:;/);
    assert.match(srcdoc, /url\("\/fonts\/NotoSansCJKsc-Regular\.otf"\)/);
    assert.match(srcdoc, /<script src="\/assets\/motion-templates\/three\.min\.js"><\/script>/);
    assert.doesNotMatch(srcdoc, /https:\/\/evil\.example/);
  }
});

test("Studio srcdoc uses an http origin for absolute font and THREE URLs", () => {
  const srcdoc = withWindow(
    { protocol: "http:", origin: "http://127.0.0.1:5173" },
    () => build("const scene = new THREE.Scene();"),
  );
  assert.match(srcdoc, /<base href="http:\/\/127\.0\.0\.1:5173\/" \/>/);
  assert.match(srcdoc, /font-src data: http:\/\/127\.0\.0\.1:5173;/);
  assert.match(srcdoc, /url\("http:\/\/127\.0\.0\.1:5173\/fonts\/NotoSansCJKsc-Regular\.otf"\)/);
  assert.match(srcdoc, /<script src="http:\/\/127\.0\.0\.1:5173\/assets\/motion-templates\/three\.min\.js"><\/script>/);
});
