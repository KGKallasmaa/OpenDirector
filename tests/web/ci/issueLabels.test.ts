import assert from "node:assert/strict";
import test from "node:test";
import classifier from "../../../scripts/github/issue-labels.cjs";
import autoLabels from "../../../scripts/github/auto-labels.cjs";
import { validate } from "../../../scripts/github/auto-labels.cjs";
import { readFileSync } from "node:fs";
import routing from "../../../scripts/github/reviewer-routing.cjs";

// Issue Labels
{
  const { allowed, inputFor, fallback, run } = classifier;
  const catalog = ['area:ci', 'area:harness', 'priority:p0', 'priority:p1', 'priority:p2', 'type:bug', 'ready'].map(name => ({name}));
  const content = (names: string[], confidence = 0.95) => JSON.stringify({labels:names.map(name => ({name, confidence}))});
  test("Issue Labels — issue policy accepts only catalog areas and one priority, preserving manual priority", () => {
    // issue policy accepts only catalog areas and one priority, preserving manual priority
    {
      assert.deepEqual(validate(content(['area:ci','priority:p1']),catalog,[],allowed),['area:ci','priority:p1']);
      assert.deepEqual(validate(content(['priority:p0']),catalog,['priority:p2'],allowed),[]);
      assert.deepEqual(validate(content(['area:ci'],0.5),catalog,[],allowed),[]);
      for (const names of [['ready'],['type:bug'],['area:invented'],['priority:p3'],['priority:p0','priority:p1']])
        assert.throws(() => validate(content(names),catalog,[],allowed));
    }
    // bounded bilingual fallback never assigns priority or invents labels
    {
      assert.equal(inputFor({body:'a'.repeat(20000)}).body.length,12000);
      assert.deepEqual(fallback({title:'Codex installation / 安装'},catalog,[]),['area:harness']);
      assert.deepEqual(fallback({title:'GitHub Actions urgent priority:p0'},catalog,[]),['area:ci']);
      assert.deepEqual(fallback({title:'GitHub Actions'},catalog,['area:ci']),[]);
    }
    // UX fallback matches explicit bilingual reports using the live catalog
    {
      const uxCatalog = [{ name: 'area:ux' }];
      for (const title of ['Improve user experience', 'Improve interaction design', '改善用户体验', '调整交互设计', 'Improve UX']) {
        assert.deepEqual(fallback({ title }, uxCatalog, []), ['area:ux']);
      }
      assert.deepEqual(fallback({ title: 'Improve UX' }, uxCatalog, ['area:ux']), []);
      assert.deepEqual(fallback({ title: '改善用户体验' }, catalog, []), []);
      assert.deepEqual(fallback({ title: 'Fix a UI crash' }, uxCatalog, []), []);
    }
  });
  function fixture() {
    const added: string[][] = [];
    const initial = {title:'GitHub Actions failure',body:'Report',state:'open',updated_at:'old',labels:[] as {name:string}[]};
    let latest = structuredClone(initial), reads = 0, calls = 0;
    const summary = {addHeading(){return this;},addRaw(){return this;},async write(){}};
    const args = {
      context:{eventName:'issues',payload:{action:'opened',issue:{number:1}},repo:{owner:'o',repo:'r'}},
      core:{warning(){},info(){},summary}, apiKey:'fixture-only',
      fetchImpl:async () => {calls++; return new Response(JSON.stringify({choices:[{message:{content:content(['area:ci','priority:p1'])}}]}));},
      github:{paginate:async () => catalog,rest:{issues:{listLabelsForRepo:'labels',
        get:async () => ({data:structuredClone(reads++ === 0 ? initial : latest)}),
        addLabels:async ({labels}:{labels:string[]}) => {added.push(labels);},
      }}},
    };
    return {args,added,initial,latest, calls:() => calls};
  }
  test("Issue Labels — fixture / run", async () => {
    // opened, edited and reopened classify areas and priority
    {
      for (const action of ['opened','edited','reopened']) {
        const f=fixture(); f.args.context.payload.action=action; await run(f.args);
        assert.deepEqual(f.added,[['area:ci','priority:p1']]); assert.equal(f.calls(),1);
      }
    }
    // manual priority remains authoritative
    {
      const f=fixture(); f.initial.labels=[{name:'priority:p2'}]; f.latest.labels=[{name:'priority:p2'}];
      await run(f.args); assert.deepEqual(f.added,[['area:ci']]);
    }
    // missing key, invalid output and provider failures use area-only fallback
    {
      for (const mode of ['key','network','malformed','forbidden','oversized']) {
        const f=fixture();
        if (mode === 'key') f.args.apiKey='';
        else f.args.fetchImpl=async () => {
          if (mode === 'network') throw new Error('secret must not be logged');
          if (mode === 'oversized') return new Response('x'.repeat(64001));
          return new Response(mode === 'malformed' ? '{}' : JSON.stringify({choices:[{message:{content:content(['ready'])}}]}));
        };
        await run(f.args); assert.deepEqual(f.added,[['area:ci']]);
        if (mode === 'key') assert.equal(f.calls(),0);
      }
    }
    // changed issue content, labels, timestamps or state suppress stale results
    {
      for (const field of ['title','body','labels','updated_at','state'] as const) {
        const f=fixture();
        if (field === 'labels') f.latest.labels=[{name:'priority:p0'}];
        else f.latest[field]=field === 'state' ? 'closed' : 'changed';
        await run(f.args); assert.deepEqual(f.added,[]);
      }
    }
    // closed issues, PRs and manual label events never classify
    {
      for (const mode of ['closed','pr','labeled','unlabeled','wrong-event']) {
        const f=fixture();
        if (mode === 'closed') f.initial.state='closed';
        else if (mode === 'pr') Object.assign(f.initial,{pull_request:{}});
        else if (mode === 'wrong-event') f.args.context.eventName='pull_request_target';
        else f.args.context.payload.action=mode;
        await run(f.args); assert.equal(f.calls(),0); assert.deepEqual(f.added,[]);
      }
    }
  });
  test('label write errors are surfaced rather than reported as success', async () => {
    const f=fixture(); f.args.github.rest.issues.addLabels=async () => {throw new Error('permission denied');};
    await assert.rejects(run(f.args),/permission denied/);
  });
}

// Reviewer Routing
{
  const { selectReviewers, run } = routing;

  test("Reviewer Routing — reviewer workflow action references use full 40-character commit pins", () => {
    // reviewer workflow action references use full 40-character commit pins
    {
      const workflow = readFileSync(new URL('../../../.github/workflows/reviewer-routing.yml', import.meta.url), 'utf8');
      const pins = [...workflow.matchAll(/uses:\s+actions\/[\w-]+@(\S+)/g)];
      assert.equal(pins.length, 3);
      for (const [, pin] of pins) assert.match(pin, /^[0-9a-f]{40}$/);
    }
    // requests every matched label owner, with case-insensitive deduplication
    {
      assert.deepEqual(selectReviewers({labels: ['area:canvas', 'area:timeline'], author: 'someone'}),
        ['allendyu', 'Probiotics5333']);
      assert.deepEqual(selectReviewers({labels: ['area:ci', 'area:desktop'], author: 'WANGTIANCE'}),
        ['yenuo26', 'david6666666']);
    }
    // preserves existing requests and completed reviews
    {
      assert.deepEqual(selectReviewers({labels: ['area:agent'], author: 'someone',
        requested: ['fayespica'], reviewed: ['WUZHF9']}), []);
    }
    // uses all fallback owners only when no label matches
    {
      assert.deepEqual(selectReviewers({labels: ['type:docs'], author: 'someone'}),
        ['hsliuustc0106', 'princepride']);
      assert.deepEqual(selectReviewers({labels: ['area:performance'], author: 'kunkunblueberry'}), []);
    }
  });
  type FixturePr = {
    state?: string;
    draft?: boolean;
    user?: { login: string };
    requested_reviewers?: { login: string }[];
    labels?: { name: string }[];
  };
  function fixture(pr: FixturePr) {
    const calls: string[] = [];
    const summary = {addHeading(){return this;}, addRaw(){return this;}, addTable(){return this;}, async write(){}};
    return {calls, args: {context: {eventName: 'pull_request_target', repo: {owner:'o',repo:'r'},
      payload: {action: 'opened', pull_request:{number: 1}}}, core: {info(){}, warning(){}, summary}, github: {
        paginate: async () => [], rest: {
        issues: {
          getLabel: async (_request: {name: string}): Promise<void> => {},
          createLabel: async (_request: {name: string}): Promise<void> => {},
        }, pulls: {
          get: async () => ({data: pr}), listReviews: {},
          requestReviewers: async (request: {reviewers: string[]}) => { calls.push(request.reviewers[0]);
            if (request.reviewers[0] === 'yenuo26') throw Object.assign(new Error('unavailable'), {status:422}); },
        }},
      }}};
  }
  test("Reviewer Routing — fixture / run", async () => {
    // uses fresh labels and continues after an unavailable reviewer
    {
      const f = fixture({state:'open', draft:false, user:{login:'someone'}, requested_reviewers:[], labels:[{name:'area:ci'}]});
      await run(f.args);
      assert.deepEqual(f.calls, ['yenuo26', 'wangtiance']);
    }
    // draft PRs do not send invitations
    {
      const f = fixture({state:'open', draft:true});
      await run(f.args);
      assert.deepEqual(f.calls, []);
    }
    // label sync creates only missing labels and preserves existing ones
    {
      const f = fixture({});
      f.args.context.eventName = 'push';
      const created: string[] = [];
      f.args.github.rest.issues = {
        getLabel: async ({name}) => {
          if (name !== 'area:docs') throw Object.assign(new Error('missing'), {status:404});
        },
        createLabel: async ({name}) => { created.push(name); },
      };
      await run(f.args);
      assert.deepEqual(created, ['area:performance', 'area:desktop', 'area:ux']);
      assert.deepEqual(f.calls, []);
    }
    // permission errors remain failures instead of silently dropping reviewers
    {
      const f = fixture({state:'open', draft:false, user:{login:'someone'}, requested_reviewers:[], labels:[{name:'area:performance'}]});
      f.args.github.rest.pulls.requestReviewers = async () => { throw Object.assign(new Error('forbidden'), {status:403}); };
      await assert.rejects(run(f.args), /forbidden/);
    }
    // removing the last mapped label does not invite fallback reviewers
    {
      const f = fixture({state:'open', draft:false, user:{login:'someone'}, requested_reviewers:[{login:'wangtiance'}], labels:[{name:'type:ci'}]});
      f.args.context.payload.action = 'unlabeled';
      await run(f.args);
      assert.deepEqual(f.calls, []);
    }
  });
  test("Reviewer Routing — label removal still routes remaining mapped labels", async () => {
    // label removal still routes remaining mapped labels
    {
      const f = fixture({state:'open', draft:false, user:{login:'someone'}, requested_reviewers:[], labels:[{name:'area:performance'}]});
      f.args.context.payload.action = 'unlabeled';
      await run(f.args);
      assert.deepEqual(f.calls, ['kunkunblueberry']);
    }
    // opening an unmapped PR still invites all fallback reviewers
    {
      const f = fixture({state:'open', draft:false, user:{login:'someone'}, requested_reviewers:[], labels:[]});
      await run(f.args);
      assert.deepEqual(f.calls, ['hsliuustc0106', 'princepride']);
    }
  });
}

// Auto Labels
{
  const { validate, fallback, inputFor, run } = autoLabels;
  const catalog = [{name:'area:ci'}, {name:'type:ci'}, {name:'type:bug'}, {name:'priority:p0'}];
  test("Auto Labels — only existing permitted confident labels are applied, preserving manual type", () => {
    // only existing permitted confident labels are applied, preserving manual type
    {
      assert.deepEqual(validate(JSON.stringify({labels:[{name:'area:ci',confidence:0.9},{name:'type:ci',confidence:0.9}]}), catalog, ['type:bug']), ['area:ci']);
      assert.deepEqual(validate('{"labels":[{"name":"area:ci","confidence":0.7}]}', catalog, []), []);
      for (const name of ['ready', 'priority:p0', 'area:invented']) {
        assert.throws(() => validate(JSON.stringify({labels:[{name,confidence:1}]}), catalog, []));
      }
      assert.throws(() => validate('{"labels":[{"name":"type:ci","confidence":1},{"name":"type:bug","confidence":1}]}', catalog, []));
    }
    // input is bounded and sensitive file patches are excluded
    {
      const input = inputFor({}, [{filename:'.env',patch:'secret'}, ...Array.from({length:300}, () => ({filename:'x',patch:'a'.repeat(5000)}))]);
      assert.equal(input.files.length, 200);
      assert.equal(input.files[0].patch, '');
      assert.ok(input.files.reduce((sum, file) => sum + (file.patch?.length ?? 0), 0) <= 32000);
    }
    // path fallback only uses known labels and does not duplicate existing labels
    {
      assert.deepEqual(fallback([{filename:'.github/workflows/x.yml'}], catalog, []), ['area:ci']);
      assert.deepEqual(fallback([{filename:'.github/workflows/x.yml'}], catalog, ['area:ci']), []);
    }
  });
  function fixture(key = 'test-only', draft = false) {
    const added: string[][] = [];
    let stale = false;
    const summary = { addHeading(){return this;}, addRaw(){return this;}, async write(){} };
    const args = {
      context: {eventName:'pull_request_target',payload:{action:'opened',pull_request:{number:1}},repo:{owner:'o',repo:'r'}},
      core:{warning(){},info(){},summary}, apiKey:key,
      fetchImpl: async () => new Response(JSON.stringify({choices:[{message:{content:'{"labels":[{"name":"area:ci","confidence":0.95}]}'}}]})),
      github:{paginate:async (method:string) => method === 'labels' ? catalog : [{filename:'.github/x.yml'}],
        rest:{pulls:{get:async () => ({data:{state:'open',draft,head:{sha:stale?'new':'old'},labels:[]}}),listFiles:'files'},
          issues:{listLabelsForRepo:'labels',addLabels:async ({labels}:{labels:string[]}) => {added.push(labels);}}}},
    };
    return {args, added, changeHead(){stale=true;}};
  }
  test("Auto Labels — fixture / run", async () => {
    // model success applies validated labels
    {
      const f=fixture(); await run(f.args); assert.deepEqual(f.added,[['area:ci']]);
    }
    // missing key falls back without making a provider call
    {
      const f=fixture(''); f.args.fetchImpl=async () => {throw new Error('must not call');};
      await run(f.args); assert.deepEqual(f.added,[['area:ci']]);
    }
    // provider failure falls back and stale heads never mutate labels
    {
      const f=fixture(); f.args.fetchImpl=async () => new Response('',{status:500});
      await run(f.args); assert.deepEqual(f.added,[['area:ci']]);
      const stale=fixture(); stale.args.fetchImpl=async () => {stale.changeHead();return new Response('{}');};
      await run(stale.args); assert.deepEqual(stale.added,[]);
    }
    // drafts and label events do not call the model
    {
      const f=fixture(); f.args.context.payload.action='labeled';
      f.args.fetchImpl=async () => {throw new Error('must not call');};
      await run(f.args); assert.deepEqual(f.added,[]);
      const draft = fixture('test-only', true);
      draft.args.fetchImpl = async () => { throw new Error('must not call'); };
      await run(draft.args); assert.deepEqual(draft.added, []);
    }
  });
}
