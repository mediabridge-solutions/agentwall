import test from 'node:test';
import assert from 'node:assert/strict';
import { createWardenModel } from '../src/warden/model.js';

function mockFetch(payload, inspect) {
  return async (url, options) => {
    inspect?.(url, options, JSON.parse(options.body));
    return { ok: true, status: 200, async json() { return payload; } };
  };
}

test('moderation sends strict schema, no tools, no storage, and returns token usage', async () => {
  const fetchImpl = mockFetch({
    output_text: JSON.stringify({ classification: 'spam', reason: 'promotional_burst', confidence: 0.91 }),
    usage: { input_tokens: 42, output_tokens: 12 }
  }, (url, options, body) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    assert.equal(options.method, 'POST');
    assert.equal(options.headers.authorization, 'Bearer secret');
    assert.equal(body.store, false);
    assert.deepEqual(body.tools, []);
    assert.equal(body.max_output_tokens, 768);
    assert.equal(body.text.format.type, 'json_schema');
    assert.equal(body.text.format.strict, true);
    assert.deepEqual(body.text.format.schema.required, ['classification', 'reason', 'confidence']);
    assert.doesNotMatch(body.input[1].content, /private-name/);
  });
  const model = createWardenModel({ apiKey: 'secret', model: 'test-model', fetchImpl });
  assert.deepEqual(await model({ task: 'moderate', message: { message: 'buy this', identity: 'private-name' } }), {
    classification: 'spam', reason: 'promotional_burst', confidence: 0.91, usage: { input: 42, output: 12 }
  });
});

test('summary bounds transcript, parent, and evidence and uses summary token ceiling', async () => {
  const fetchImpl = mockFetch({
    output_text: JSON.stringify({ title: 'Talk', summary: 'A short exchange.', topics: ['research'] }),
    usage: { input_tokens: 100, output_tokens: 20 }
  }, (_url, _options, body) => {
    assert.equal(body.max_output_tokens, 1024);
    const data = JSON.parse(body.input[1].content);
    assert.equal(data.message.message.length, 4000);
    assert.equal(data.parent.message.length, 1000);
    assert.deepEqual(data.evidence, {
      exact_duplicates: 2, near_duplicates: 1, repeated_hosts: 3,
      has_link: true, marketplace_signal: false
    });
  });
  const model = createWardenModel({ apiKey: 'secret', model: 'test-model', fetchImpl });
  const result = await model({
    task: 'summarize',
    message: { message: 'x'.repeat(5000) },
    parent: { message: 'p'.repeat(2000) },
    evidence: {
      exact_duplicates: 2, near_duplicates: 1, repeated_hosts: 3,
      has_link: true, marketplace_signal: false, visitor_id: 'private-name'
    }
  });
  assert.deepEqual(result, { title: 'Talk', summary: 'A short exchange.', topics: ['research'], usage: { input: 100, output: 20 } });
});

test('invalid structured output fails closed', async () => {
  const model = createWardenModel({
    apiKey: 'secret', model: 'test-model',
    fetchImpl: mockFetch({ output_text: '{"classification":"nope","reason":"ok","confidence":1}' })
  });
  await assert.rejects(model({ task: 'moderate', message: { message: 'hello' } }), /invalid moderation output/);
});

test('incomplete model output never becomes a verdict', async () => {
  const model=createWardenModel({apiKey:'secret',model:'fake',fetchImpl:mockFetch({
    status:'incomplete',output_text:'{"classification":"spam","reason":"promotional_burst","confidence":1}'
  })});
  await assert.rejects(model({task:'moderate',message:{message:'hello'}}),/Incomplete/);
});

test('only bounded text from the same public label enters context',async()=>{
  const fetchImpl=mockFetch({
    output_text: JSON.stringify({classification:'allow',reason:'unclear',confidence:.5})
  },(_url,_options,body)=>{
    const data=JSON.parse(body.input[1].content);
    assert.equal(data.previousUnderSameDisplayName.length,4);
    assert.equal(data.previousUnderSameDisplayName[0].message.length,350);
    assert.doesNotMatch(body.input[1].content,/private-token/);
    assert.equal(data.sameDisplayNameAsParent,true);
  });
  const history=Array(7).fill({message:'x'.repeat(500),visitor_id:'private-token'});
  await createWardenModel({apiKey:'secret',model:'test',fetchImpl})({
    task:'moderate',message:{message:'Thanks'},history,sameLabel:true,parent:{message:'OK',identity:'private-token'}
  });
});

test('batch verdicts are keyed, bounded and reject missing or mismatched cases',async()=>{
  const post_0={classification:'allow',reason:'unclear',confidence:.8};
  const post_1={classification:'spam',reason:'investment_pitch',confidence:.98};
  const run=output=>createWardenModel({apiKey:'k',model:'fake',fetchImpl:mockFetch({
    output_text:JSON.stringify(output)
  })})({task:'moderate',items:[{message:{message:'hello'}},{message:{message:'buy'}}]});
  assert.deepEqual((await run({post_1,post_0})).verdicts,[post_0,post_1]);
  await assert.rejects(run({post_0}));
  await assert.rejects(run({post_0,unknown:post_1}));
});
