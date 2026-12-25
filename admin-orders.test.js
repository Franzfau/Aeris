import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { adminOrders, dashboardOrder } from './src/admin-orders.js';

const key = 'e'.repeat(64);
const sample = { bank:'cod',id:'test',shopify_order_name:'#1001', total_minor:19995, customer:{name:'Test',private:'redact'},items:[{title:'Shoe — 41',quantity:2,lineMinor:19995, productUrl:'javascript:alert(1)'}], provider_order_id:'redact' };
async function run(token,query) {
  const res = {code:200,set(name,value){assert.match(value,/no-store/);},status(n){this.code=n; return this;},json(body){return {code:this.code,body};}};
  return adminOrders({query},createHash('sha256').update(key).digest())({get:()=>token},res);
}
test('rejects anonymous and wrong credentials before database access',async()=>{
  for(const token of [undefined,'Basic abc','Bearer '+'a'.repeat(64)]) assert.equal((await run(token,()=>assert.fail())).code,401);
});
test('read only order list, allowlisted data and correct amounts',async()=>{
  const r=await run('Bearer '+key,async sql=>{assert.match(sql,/^\s*SELECT/); return {rows:[sample]};});
  assert.equal(r.code,200);
  const [o]=r.body.orders;
  assert.equal(o.total,199.95);assert.equal(o.items,2);assert.equal(o.orderNumber,'#1001');
  assert.doesNotMatch(JSON.stringify(o),/redact|javascript/);
});
test('bank decision is distinct from settlement',()=>{
  const o=dashboardOrder({...sample,bank:'tbc',status:'approved'});
  assert.equal(o.installmentProvider,'თიბისი'); assert.equal(o.installmentStatus,'დამტკიცებულია');
  assert.equal(o.paidAmount,undefined);assert.equal(o.isReal,undefined);
});
test('database failure returns no internals',async()=>{
  assert.deepEqual(await run('Bearer '+key,()=>{throw Error('private')}),{code:503,body:{error:'orders_unavailable'}});
});
