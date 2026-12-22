package test

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestStepAgentRefusedWorkflowLaneRoutes(t *testing.T) {
	inst := newV1Install(t)
	h := newLaneHost(t, inst)
	q := laneQuery(h.d.workspace)
	base := "/api/lanes"
	routes := []map[string]any{
		{"method": "GET", "path": base + "/copies?" + q},
		{"method": "POST", "path": base + "/copies?" + q, "body": map[string]any{"kind": "new", "name": "step-copy"}},
		{"method": "GET", "path": base + "/copies/wf_0000000000000000?" + q},
		{"method": "PUT", "path": base + "/copies/wf_0000000000000000?" + q, "body": map[string]any{"path": "LANE.md", "content": "x"}},
		{"method": "DELETE", "path": base + "/copies/wf_0000000000000000?" + q},
		{"method": "POST", "path": base + "/copies/wf_0000000000000000/save?" + q, "body": map[string]any{}},
		{"method": "GET", "path": base + "/versions?" + laneQuery(h.d.workspace, "name", "sample")},
		{"method": "GET", "path": base + "/versions/content?" + laneQuery(h.d.workspace, "name", "sample", "version", "1")},
		{"method": "POST", "path": base + "/versions/start?" + q, "body": map[string]any{"name": "sample", "version": "1"}},
		{"method": "POST", "path": base + "/sessions?" + q, "body": map[string]any{"id": "wf_0000000000000000", "harness": "pi"}},
		{"method": "GET", "path": base + "/sessions?" + q},
		{"method": "POST", "path": base + "/remove?" + q, "body": map[string]any{"name": "sample", "ifHash": "sha256:" + strings.Repeat("0", 64)}},
	}
	spec, err := json.Marshal(routes)
	if err != nil {
		t.Fatal(err)
	}
	const script = `const http=require('node:http'), spec=%s, origin=%q;
const token=process.env.PF_STEP_TOKEN; if(!token) process.exit(1);
const socket=process.env.PF_DAEMON_SOCKET; if(!socket) process.exit(1);
let left=spec.length*2; const bad=[];
function done(){ if(--left===0){ if(bad.length){console.error(bad.join('\n')); process.exit(1);} console.log('refused '+spec.length+' page+uds'); } }
for (const r of spec) {
 const u=new URL(r.path, origin), body=r.body===undefined?'':JSON.stringify(r.body), headers={authorization:'Bearer '+token};
 if (r.body!==undefined) headers['content-type']='application/json';
 const req=http.request({host:u.hostname,port:u.port,path:u.pathname+u.search,method:r.method,headers:{origin:origin,...headers}},res=>{
  let text=''; res.on('data',b=>text+=b); res.on('end',()=>{
   if(res.statusCode!==401&&res.statusCode!==403) bad.push('page '+r.method+' '+r.path+' -> '+res.statusCode+' '+text);
   done();
  });});
 req.on('error',e=>{ console.error(e.message); process.exit(1); }); req.end(body);
 const uds=http.request({socketPath:socket,path:u.pathname+u.search,method:r.method,headers},res=>{
  let text=''; res.on('data',b=>text+=b); res.on('end',()=>{
   if(res.statusCode!==403&&res.statusCode!==404) bad.push('uds '+r.method+' '+r.path+' -> '+res.statusCode+' '+text);
   done();
  });});
 uds.on('error',e=>{ console.error(e.message); process.exit(1); }); uds.end(body);
}`
	probe := "node -e " + shellQuote(fmt.Sprintf(script, spec, h.origin))
	plan := envelopeVehicle()
	plan[0]["run"] = []string{probe}
	wi := inst.newWI(t, "step probes workflow lane page routes", plan, nil)
	prepareSessionPlan(t, inst, wi)
	h.d.pf(t, "submit", wi)
	dir := filepath.Join(h.d.dataDir, "cells", "default", "capsules", wi)
	waitUntil(t, 90*time.Second, "no dispatched workflow lane probe", func() bool {
		for _, event := range fakeJournal(t, dir) {
			if event["type"] == "run" && event["cmd"] == probe {
				out, _ := event["output"].(string)
				if event["exit_code"] != float64(0) || !strings.Contains(out, "refused "+fmt.Sprint(len(routes))+" page+uds") {
					t.Fatalf("step probe was not refused on every route: exit %v: %s", event["exit_code"], out)
				}
				return true
			}
		}
		return false
	})
	inst.waitWIStatus(t, wi, "done", 120*time.Second)
	if code, copies := h.call(t, "GET", base+"/copies?"+q, nil); code != 200 || len(copies["copies"].([]any)) != 0 {
		t.Fatalf("a step agent created a workflow copy: HTTP %d %v", code, copies)
	}
	if code, sessions := h.call(t, "GET", base+"/sessions?"+q, nil); code != 200 || len(sessions["sessions"].([]any)) != 0 {
		t.Fatalf("a step agent created a workflow session: HTTP %d %v", code, sessions)
	}
}
