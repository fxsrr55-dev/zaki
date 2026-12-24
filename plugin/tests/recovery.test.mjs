import test from "node:test"
import assert from "node:assert/strict"
import { classify, recoveryPlan, vpnMonitor } from "../src/recovery.ts"

test("separates authentication, connectivity and provider failures", () => {
  for (const [error, kind] of [[{status:401},"Authentication"],[{status:503},"Provider"],
    [{type:"network.error"},"Network"],[{status:429},"Quota"],[{type:"provider.free-limit"},"Quota"],[{},"Other"]])
    assert.equal(classify(error).kind,kind)
})

test("honors provider delays, rejects invalid and excessive waits", () => {
  assert.equal(classify({retryAfterMs:2345}).delay,2345)
  assert.equal(classify({headers:{"Retry-After":"42"}}).delay,42000)
  assert.equal(classify({headers:{"retry-after":"Thu, 01 Jan 1970 00:01:00 GMT"}},1000).delay,59000)
  for(const retryAfterMs of [0,-5,Infinity,86400001]) assert.equal(classify({retryAfterMs}).delay,0)
})

test("a retry and a failure cannot both schedule a continuation", async () => {
  const plan = recoveryPlan()
  let calls = 0
  const resume = async () => { calls++ }
  assert.equal(plan.reserve("manual",0,resume),false)
  assert.equal(plan.reserve("hook",10),true)
  assert.equal(plan.reserve("hook",10,resume),false)
  assert.equal(plan.reserve("done",10,resume),true)
  assert.equal(plan.reserve("done",10,resume),false)
  plan.reserve("cancel",10,resume)
  plan.cancel("cancel")
  await new Promise(resolve => setTimeout(resolve,30))
  assert.equal(calls,1)
  plan.clear()
})

test("only restores an observed VPN on connectivity loss, once", async () => {
  const id = "12345678-1234-1234-1234-123456789abc"
  let active = ""
  const calls = []
  const vpn = vpnMonitor(id, async args => {
    if(args.includes("up")) calls.push(args)
    return active
  })
  await vpn.check(true)
  active = id+":ethernet"
  await vpn.check()
  active = ""
  await vpn.check(true)
  assert.equal(calls.length,0)
  active = id+":wireguard"
  assert.equal(await vpn.check(),"Connected")
  active = ""
  await Promise.all([vpn.check(),vpn.check(true),vpn.check(true)])
  assert.deepEqual(calls,[["--wait","10","connection","up","uuid",id]])
})
