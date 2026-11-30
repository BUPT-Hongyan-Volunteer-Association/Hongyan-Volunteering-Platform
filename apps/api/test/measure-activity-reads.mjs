import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Logger } from '@nestjs/common';
import pg from 'pg';
import { withFlowAccounts } from './flow-accounts-fixture.mjs';

// Diagnostic for a dedicated process. Count only SQL actually returned to this process.
let sample, explainInput;
const query = pg.Client.prototype.query;
pg.Client.prototype.query = function (...args) {
  const trace = sample, text = String(args[0]?.text ?? args[0]), start = performance.now();
  if (trace && text.includes('WITH filtered AS MATERIALIZED')) explainInput = args[0];
  const result = query.apply(this, args);
  if (trace && result?.then) result.then(r => trace.push({ text, rows: r.rows?.length ?? 0, ms: performance.now()-start }), () => {});
  return result;
};
Logger.overrideLogger(['error']);
let cleanup;
function p95(times) { return Math.round([...times].sort((a,b) => a-b)[Math.ceil(times.length*.95)-1] * 10) / 10; }
async function measure(label, run, expected, n = 20) {
  const times = [], rows = [], sql = [], locks = [], histories = [];
  for (let i = -1; i < n; i++) {
    sample = [];
    const start = performance.now(), response = await run(i);
    const elapsed = performance.now()-start, trace = sample;
    sample = undefined;
    assert.equal(response.status, expected, response.code);
    if (i < 0) continue;
    times.push(elapsed); sql.push(trace.length); rows.push(trace.reduce((sum,x) => sum+x.rows,0));
    histories.push(trace.filter(x=>/FROM\s+(?:"public"\.)?"activity_(revision|review)"/i.test(x.text)).reduce((sum,x)=>sum+x.rows,0));
    locks.push(...trace.filter(x => /SELECT id(?:, published_revision)? FROM activity WHERE id=.*FOR UPDATE/.test(x.text)).map(x=>x.ms));
  }
  console.log(JSON.stringify({label, n, p95Ms:p95(times), sqlP95:p95(sql), rowsP95:p95(rows),
    revisionAndReviewRowsP95:p95(histories), lockQueryP95Ms:locks.length ? p95(locks) : null}));
}
try {
  await withFlowAccounts({after(fn){cleanup=fn;}}, async ({ db, owner, student, sample: activity }) => {
    const base = activity.revisions[0], id = activity.id;
    await db.activityRevision.createMany({data:Array.from({length:100},(_,i)=>({
      activity_id:id, revision:i+2, revision_state:i%2?'rejected':'withdrawn', content:base.content,
      created_by:base.created_by,
    }))});
    await db.activity.update({where:{id},data:{working_revision:101}});
    const current = () => owner.request('/organizer/activities/'+id);
    await measure('management-detail-101-revisions',current,200);
    assert.equal((await current()).data.activity.schedule_revision,1);
    const apply = () => student.write('POST','/activities/'+id+'/registrations',{published_revision:1});
    await measure('apply-101-revisions',apply,201);
    // Deliberate, measured row lock hold to distinguish queueing from SQL execution cost.
    let acquired;
    const ready = new Promise(done=>{acquired=done;});
    const holder = db.$transaction(async tx=>{
      await tx.$queryRaw`SELECT id FROM activity WHERE id=${id}::uuid FOR UPDATE`;
      acquired(); await delay(120);
    });
    await ready;
    sample=[]; const response=await apply(), trace=sample; sample=undefined;
    await holder; assert.equal(response.status,201);
    console.log(JSON.stringify({label:'controlled-lock',heldMs:120,queryMs:trace.filter(x=>x.text.includes('FROM activity WHERE id=')&&x.text.includes('FOR UPDATE')).map(x=>Math.round(x.ms))}));
    let added = 0;
    for (const scale of [100,1000,10000]) {
      const count = scale - await db.activity.count();
      const rows = Array.from({length:count},(_,i)=>({id:randomUUID(),activity_code:'Q-'+String(added+i).padStart(5,'0'),
        status:'published',working_revision:2,published_revision:1}));
      for(let offset=0;offset<count;offset+=250) {
        const group=rows.slice(offset,offset+250);
        await db.activity.createMany({data:group});
        await db.activityMember.createMany({data:group.map(a=>({activity_id:a.id,account_id:base.created_by,member_role:'owner'}))});
        await db.activityRevision.createMany({data:group.flatMap((a,i)=>[1,2].map(revision=>{
          const ix=added+offset+i, title=revision===1&&ix%100===0?'查找_%':'普通活动';
          return {activity_id:a.id,revision,created_by:base.created_by,revision_state:revision===1?'approved':ix%2?'withdrawn':'rejected',
            content:{...base.content,title,campus:ix%3?'两个校区':'海淀'}};
        }))});
      }
      added+=count;
      const search = async () => {
        const response = await student.request('/activities?q='+encodeURIComponent('查找_%')+'&campus='+encodeURIComponent('西土城校区'));
        if(response.status===200) {
          assert.equal(response.data.total,Math.ceil(added/100));
          assert.deepEqual(response.data.items.map(item=>item.activity_code),
            Array.from({length:Math.min(20,Math.ceil(added/100))},(_,i)=>'Q-'+String(i*100).padStart(5,'0')));
        }
        return response;
      };
      await measure('public-search-'+scale,search,200);
      if (explainInput) {
        const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
        await client.connect();
        try {
          const result = await client.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) '+explainInput.text, explainInput.values);
          const plan = result.rows[0]['QUERY PLAN'][0], scans = [];
          function walk(node) {
            if (node['Relation Name']) scans.push([node['Node Type'], node['Relation Name'], node['Actual Rows'], node['Actual Loops']]);
            for (const child of node.Plans ?? []) walk(child);
          }
          walk(plan.Plan);
          console.log(JSON.stringify({label:'version-filter-plan', scale, ms:plan['Execution Time'], scans}));
        } finally { await client.end(); }
      }
    }
  });
} finally { pg.Client.prototype.query=query; await cleanup?.(); }
