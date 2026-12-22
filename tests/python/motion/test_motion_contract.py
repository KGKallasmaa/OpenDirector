from __future__ import annotations

import copy
from uuid import uuid4

import pytest

from opendirector.application.motion.motion_composition import (
    apply_motion_document_edit,
    build_new_motion_document,
)
from opendirector.application.motion.motion_web_edit import (
    evaluate_motion_contract,
    execute_motion_edit,
)
from opendirector.domain.projects import ProjectError

pytestmark = pytest.mark.cpu


def _valid_web() -> dict:
    return {
        "version": 1,
        "baseWidth": 1920,
        "baseHeight": 1080,
        "theme": {
            "background": "#0f172a",
            "accentColor": "#38bdf8",
            "textColor": "#f8fafc",
        },
        "html": (
            '<div data-clip-id="bg" data-track="motion" data-name="BG" data-start="0" data-end="6" data-locked="true" '
            'style="position:absolute;inset:0;background:#0f172a"></div>'
            '<div data-clip-id="hero" data-track="text" data-name="Hero" data-editable="text" '
            'data-start="0.2" data-end="5.8" data-enter="fade-in" data-enter-dur="0.4" '
            'style="position:absolute;left:120px;top:140px;width:640px;height:140px;">Launch</div>'
        ),
        "css": ".hero { color: #f8fafc; }",
        "script": "",
        "overrides": {},
    }


def _run_edit(fn_name: str, args: dict, *, web: dict | None = None, duration: float = 6.0):
    base = copy.deepcopy(web if web is not None else _valid_web())
    return execute_motion_edit(
        fn_name,
        args,
        working_web=base,
        working_duration=duration,
        selected_ids=[],
        connected_texts=[],
        connected_images=[],
        connected_videos=[],
        audio_titles=[],
    )


@pytest.mark.parametrize(
    ("expected_code", "html", "css", "script"),
    [
        (
            "MOTION_NO_CLIPS",
            '<div class="plain" style="position:absolute;left:40px;top:40px;">No clips</div>',
            "",
            "",
        ),
        (
            "MOTION_DUPLICATE_CLIP_ID",
            '<div data-clip-id="dup" data-track="text" data-start="0" data-end="4">A</div>'
            '<div data-clip-id="dup" data-track="text" data-start="1" data-end="5">B</div>',
            "",
            "",
        ),
        (
            "MOTION_EXTERNAL_URL",
            '<div data-clip-id="img" data-track="motion" data-start="0" data-end="4">'
            '<img src="https://cdn.example.com/pic.png" /></div>',
            "",
            "",
        ),
        (
            "MOTION_CSS_TIME_UNIT_MISMATCH",
            '<div data-clip-id="hero" data-track="text" data-start="0" data-end="4">Hi</div>',
            ".hero { --p: clamp(0, calc((var(--clip-t) - 0.3s) / 0.5s), 1); }",
            "",
        ),
        (
            "MOTION_FULL_STAGE_INSET",
            '<div data-clip-id="hero" data-track="text" data-start="0" data-end="4">Hi</div>',
            "[data-clip-id] { position: absolute; inset: 0; }",
            "",
        ),
        (
            "MOTION_ORTHOGONAL_TRANSFORM_CLOBBER",
            '<div data-clip-id="hero" data-track="text" data-start="0" data-end="4">Hi</div>',
            "",
            "const el = ctx.clip('hero'); if (el) el.style.translate = '10px 0';",
        ),
        (
            "MOTION_COMPOUND_TEXT_CLIP",
            '<div data-clip-id="scene-1" data-track="text" data-start="0" data-end="5">'
            "<h1>Headline Copy</h1><p>Subtitle Description</p>"
            "</div>",
            "",
            "",
        ),
        (
            "MOTION_INVALID_CLIP_TIMING",
            '<div data-clip-id="bad-t" data-track="text" data-start="4.0" data-end="2.0">Bad</div>',
            "",
            "",
        ),
    ],
)
def test_hard_contract_violations_reject_atomically(expected_code: str, html: str, css: str, script: str):
    report = evaluate_motion_contract({"html": html, "css": css, "script": script}, 6.0)
    assert report.ok is False
    assert expected_code in report.error_codes()
    assert all(d.stage == "contract" and d.severity == "error" and d.repair_hint for d in report.errors)

    before = _valid_web()
    res, next_web, next_dur, mutated, _ = _run_edit(
        "replace_composition",
        {"html": html, "css": css, "script": script, "duration": 6.0},
        web=before,
        duration=6.0,
    )
    assert res["ok"] is False
    assert mutated is False
    assert res["errorCode"] == "motion_contract_violation"
    assert next_web == before
    assert next_dur == 6.0
    assert any(d["code"] == expected_code for d in res["diagnostics"])


def test_soft_advisories_allow_commit_with_lint_warnings():
    html = (
        '<div data-clip-id="cap-1" data-track="text" data-name="一" data-start="0.7" data-end="1.4" data-enter="slide-up" data-enter-dur="0.5">第一章</div>'
        '<div data-clip-id="cap-2" data-track="text" data-name="二" data-start="1.2" data-end="3.0" data-enter="slide-up">第二章</div>'
        '<div data-clip-id="box-1" data-track="motion" data-name="三" data-start="0.9" data-end="3.0" data-enter="slide-up"></div>'
        '<div data-clip-id="box-2" data-track="motion" data-name="四" data-start="3.5" data-end="5.0" data-enter="slide-up"></div>'
        '<div data-clip-id="end-1" data-track="motion" data-name="五" data-start="11.5" data-end="14.0" data-enter="slide-up"></div>'
    )
    css = ".cap { font-style: italic; }"
    report = evaluate_motion_contract({"html": html, "css": css, "script": ""}, 14.0)
    assert report.ok is True
    warn_codes = {d.code for d in report.warnings}
    assert {
        "MOTION_CJK_ITALIC",
        "MOTION_OPENING_EMPTY",
        "MOTION_SHORT_TEXT_HOLD",
        "MOTION_TEXT_OVERLAP",
        "MOTION_STATIC_STRETCH",
        "MOTION_UNIFORM_ENTRANCE",
    }.issubset(warn_codes)

    res, _, _, mutated, _ = _run_edit(
        "replace_composition",
        {"html": html, "css": css, "script": "", "duration": 14.0},
        duration=14.0,
    )
    assert res["ok"] is True
    assert mutated is True
    assert len(res.get("lintWarnings") or []) >= 6

    no_text_report = evaluate_motion_contract(
        {
            "html": '<div data-clip-id="m1" data-track="motion" data-start="0" data-end="4"><h1>Headline</h1></div>',
            "css": "",
            "script": "",
        },
        4.0,
    )
    assert no_text_report.ok is True
    assert any(d.code == "MOTION_NO_TEXT_TRACK" for d in no_text_report.warnings)


def test_incremental_repair_on_legacy_doc_requires_strict_error_reduction():
    legacy_web = _valid_web()
    legacy_web["css"] = ".hero { --p: clamp(0, calc((var(--clip-t) - 0.3s) / 0.5s), 1); }"
    legacy_web["script"] = "const el = ctx.clip('hero'); if (el) el.style.translate = '5px 0';"

    before_report = evaluate_motion_contract(legacy_web, 6.0)
    assert set(before_report.error_codes()) == {
        "MOTION_CSS_TIME_UNIT_MISMATCH",
        "MOTION_ORTHOGONAL_TRANSFORM_CLOBBER",
    }

    no_progress_res, web_after_fail, _, mutated_fail, _ = _run_edit(
        "patch_css",
        {"css": ".hero { color: #fff; --p: clamp(0, calc((var(--clip-t) - 0.2s) / 0.5s), 1); }"},
        web=legacy_web,
    )
    assert no_progress_res["ok"] is False
    assert mutated_fail is False
    assert no_progress_res["errorCode"] == "motion_contract_violation"
    assert web_after_fail == legacy_web

    step1_res, web_after_step1, _, mutated_step1, _ = _run_edit(
        "patch_css",
        {"css": ".hero { color: #fff; --p: clamp(0, calc((var(--clip-t) - 0.3) / 0.5), 1); }"},
        web=legacy_web,
    )
    assert step1_res["ok"] is True
    assert mutated_step1 is True
    assert len(step1_res.get("remainingDiagnostics") or []) == 1
    assert step1_res["remainingDiagnostics"][0]["code"] == "MOTION_ORTHOGONAL_TRANSFORM_CLOBBER"

    step2_res, web_after_step2, _, mutated_step2, _ = _run_edit(
        "patch_script",
        {"script": "const el = ctx.clip('hero'); if (el) el.style.opacity = '0.9';"},
        web=web_after_step1,
    )
    assert step2_res["ok"] is True
    assert mutated_step2 is True
    assert "remainingDiagnostics" not in step2_res
    assert evaluate_motion_contract(web_after_step2, 6.0).ok is True


def test_composition_service_enforces_same_hard_contract_gate():
    project_id = uuid4()
    editor_id = uuid4()
    with pytest.raises(ProjectError) as exc_info:
        build_new_motion_document(
            project_id=project_id,
            editor_id=editor_id,
            html='<div data-clip-id="a" data-track="text" data-start="0" data-end="4">A</div>',
            css="[data-clip-id] { inset: 0; }",
        )
    assert exc_info.value.code == "motion_contract_violation"
    assert exc_info.value.status == 422

    doc, _ = build_new_motion_document(
        project_id=project_id,
        editor_id=editor_id,
        html=_valid_web()["html"],
        css=_valid_web()["css"],
    )
    with pytest.raises(ProjectError) as edit_exc:
        apply_motion_document_edit(
            doc,
            "patch_script",
            {"script": "const el = ctx.clip('hero'); if (el) el.style.scale = '1.2';"},
        )
    assert edit_exc.value.code == "motion_contract_violation"
    assert edit_exc.value.status == 422


def test_multi_clip_violations_emit_per_clip_diagnostics_and_allow_incremental_repair():
    html = (
        '<div data-clip-id="t1" data-track="text" data-start="0" data-end="3"><h1>A</h1></div>'
        '<div data-clip-id="t2" data-track="text" data-start="1" data-end="4"><p>B</p></div>'
        '<div data-clip-id="bad-a" data-track="motion" data-start="3" data-end="1"></div>'
        '<div data-clip-id="bad-b" data-track="motion" data-end="0"></div>'
        '<div data-clip-id="dup-1" data-track="motion" data-start="0" data-end="2"></div>'
        '<div data-clip-id="dup-1" data-track="motion" data-start="2" data-end="4"></div>'
        '<div data-clip-id="dup-2" data-track="motion" data-start="0" data-end="2"></div>'
        '<div data-clip-id="dup-2" data-track="motion" data-start="2" data-end="4"></div>'
    )
    report = evaluate_motion_contract({"html": html, "css": "", "script": ""}, 6.0)
    assert report.ok is False
    keys = report.error_keys()
    assert ("contract", "MOTION_COMPOUND_TEXT_CLIP", "t1") in keys
    assert ("contract", "MOTION_COMPOUND_TEXT_CLIP", "t2") in keys
    assert ("contract", "MOTION_INVALID_CLIP_TIMING", "bad-a") in keys
    assert ("contract", "MOTION_INVALID_CLIP_TIMING", "bad-b") in keys
    assert ("contract", "MOTION_DUPLICATE_CLIP_ID", "dup-1") in keys
    assert ("contract", "MOTION_DUPLICATE_CLIP_ID", "dup-2") in keys

    legacy_two_compound = _valid_web()
    legacy_two_compound["html"] = (
        '<div data-clip-id="t1" data-track="text" data-start="0" data-end="3"><h1>A</h1></div>'
        '<div data-clip-id="t2" data-track="text" data-start="1" data-end="4"><p>B</p></div>'
    )
    res1, web1, _, mutated1, _ = _run_edit(
        "upsert_clip_html",
        {
            "id": "t1",
            "html": '<div data-clip-id="t1" data-track="text" data-start="0" data-end="3">A</div>',
        },
        web=legacy_two_compound,
    )
    assert res1["ok"] is True and mutated1 is True
    assert len(res1.get("remainingDiagnostics") or []) == 1
    assert res1["remainingDiagnostics"][0]["clipId"] == "t2"

    res2, web2, _, mutated2, _ = _run_edit(
        "upsert_clip_html",
        {
            "id": "t2",
            "html": '<div data-clip-id="t2" data-track="text" data-start="1" data-end="4">B</div>',
        },
        web=web1,
    )
    assert res2["ok"] is True and mutated2 is True
    assert "remainingDiagnostics" not in res2
    assert evaluate_motion_contract(web2, 6.0).ok is True


def test_remove_clips_and_patch_clips_enforce_hard_contract_gate():
    base = _valid_web()
    rm_res, rm_web, _, rm_mutated, _ = _run_edit(
        "remove_clips",
        {"ids": ["bg", "hero"], "unlock": True},
        web=base,
    )
    assert rm_res["ok"] is False and rm_mutated is False
    assert rm_res["errorCode"] == "motion_contract_violation"
    assert any(d["code"] == "MOTION_NO_CLIPS" for d in rm_res["diagnostics"])
    assert rm_web == base

    inset_only_web = {
        **_valid_web(),
        "html": (
            '<div data-clip-id="bg" data-track="motion" data-name="BG" data-start="0" data-end="6" data-locked="true" '
            'style="position:absolute;inset:0;background:#0f172a"><span>Nested</span></div>'
        ),
    }
    patch_res, patched_web, _, patch_mutated, _ = _run_edit(
        "patch_clips",
        {"patches": [{"id": "bg", "locked": False}], "unlock": True},
        web=inset_only_web,
    )
    assert patch_res["ok"] is False and patch_mutated is False
    assert patch_res["errorCode"] == "motion_contract_violation"
    assert any(d["code"] == "MOTION_FULL_STAGE_INSET" for d in patch_res["diagnostics"])
    assert patched_web == inset_only_web


def test_inline_svg_xmlns_allowed_while_real_external_urls_rejected():
    from opendirector.application.motion.motion_reference_assets import sanitize_source_svg

    svg_res = sanitize_source_svg(
        '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 100 100">'
        '<rect width="80" height="80" fill="#e5484d"/>'
        "</svg>"
    )
    assert svg_res["ok"] is True
    svg_markup = svg_res["svgMarkup"]
    assert "http://www.w3.org/2000/svg" in svg_markup

    clip_html = (
        '<div data-clip-id="logo" data-track="motion" data-name="Logo" '
        'data-start="0" data-end="5" style="position:absolute;left:80px;top:80px;width:120px;height:120px;">'
        f"{svg_markup}"
        "</div>"
    )
    up_res, up_web, _, up_mutated, _ = _run_edit("upsert_clip_html", {"id": "logo", "html": clip_html})
    assert up_res["ok"] is True and up_mutated is True
    assert evaluate_motion_contract(up_web, 6.0).ok is True

    rep_res, rep_web, _, rep_mutated, _ = _run_edit(
        "replace_composition",
        {"html": clip_html, "css": "", "script": "", "duration": 6.0},
    )
    assert rep_res["ok"] is True and rep_mutated is True
    assert evaluate_motion_contract(rep_web, 6.0).ok is True

    dual_ext_web = {
        **_valid_web(),
        "html": (
            '<div data-clip-id="img" data-track="motion" data-start="0" data-end="4">'
            '<img src="https://cdn.example.com/a.png" /></div>'
        ),
        "css": ".bg { background-image: url(https://cdn.example.com/b.png); }",
    }
    dual_report = evaluate_motion_contract(dual_ext_web, 6.0)
    assert ("contract", "MOTION_EXTERNAL_URL", "html") in dual_report.error_keys()
    assert ("contract", "MOTION_EXTERNAL_URL", "css") in dual_report.error_keys()

    css_fix_res, _, _, css_fix_mutated, _ = _run_edit(
        "patch_css",
        {"css": ".bg { background: #0f172a; }"},
        web=dual_ext_web,
    )
    assert css_fix_res["ok"] is True and css_fix_mutated is True
    assert len(css_fix_res.get("remainingDiagnostics") or []) == 1
    assert css_fix_res["remainingDiagnostics"][0]["field"] == "html"


def test_bilingual_error_localization_for_motion_contract_and_harness_codes():
    from opendirector.domain.creation.contract_messages import contract_message, contract_text
    from opendirector.infrastructure.chrome_motion_frames import ChromeMotionFrameProvider
    from opendirector.ports.motion_frames import MotionFrameRequest, validate_png_frame
    from opendirector_api.localization import localized_error_for_language

    for code, fields in (
        ("motion_frame_format", {}),
        ("motion_contract_violation", {"codes": "MOTION_NO_CLIPS"}),
        ("motion_repair_no_progress", {}),
        ("motion_budget_exhausted", {}),
    ):
        en_msg = contract_text(code, **fields)
        zh_msg = contract_message(code, "zh-CN", en_msg, fields)
        en_roundtrip = contract_message(code, "en-US", en_msg, fields)
        assert zh_msg and zh_msg != en_msg
        assert en_roundtrip == en_msg
        zh_api = localized_error_for_language("zh-CN", chinese=en_msg, status=422, code=code)
        en_api = localized_error_for_language("en-US", chinese=en_msg, status=422, code=code)
        assert zh_api == zh_msg
        assert en_api == en_msg
        assert zh_api != en_api

    with pytest.raises(ProjectError) as png_exc:
        validate_png_frame(b"invalid", 64, 64)
    assert png_exc.value.code == "motion_frame_format"
    zh_png = localized_error_for_language("zh-CN", chinese=str(png_exc.value), status=500, code=png_exc.value.code)
    en_png = localized_error_for_language("en-US", chinese=str(png_exc.value), status=500, code=png_exc.value.code)
    assert any("\u4e00" <= ch <= "\u9fff" for ch in zh_png)
    assert not any("\u4e00" <= ch <= "\u9fff" for ch in en_png)

    with pytest.raises(ProjectError) as dim_exc:
        list(ChromeMotionFrameProvider().render_frames(MotionFrameRequest(html="", width=64, height=64, times=(0.0,))))
    assert dim_exc.value.code == "motion_frame_format"
    zh_dim = localized_error_for_language("zh-CN", chinese=str(dim_exc.value), status=400, code=dim_exc.value.code)
    en_dim = localized_error_for_language("en-US", chinese=str(dim_exc.value), status=400, code=dim_exc.value.code)
    assert any("\u4e00" <= ch <= "\u9fff" for ch in zh_dim)
    assert not any("\u4e00" <= ch <= "\u9fff" for ch in en_dim)
