'use strict';
// Step A: Decisions screen back end. Kill switches OFF by default:
// MANNA_AUTOMATION, MANNA_AUTO_COLLECT/ENRICH/SOCIAL must equal '1' to run/execute.
// Defaults for Michael to confirm: ceiling 250, spend cap TBD (null), weekdays only.
// PACKAGE 2 RULE: ai_spend_cap_cents null means DO NOT RUN. Never unlimited.
function switches(env=process.env){return{master:env.MANNA_AUTOMATION==='1',collect:env.MANNA_AUTO_COLLECT==='1',enrich:env.MANNA_AUTO_ENRICH==='1',social:env.MANNA_AUTO_SOCIAL==='1'};}
function audit(db,t,a,d){db.prepare('INSERT INTO automation_audit(tenant_id,action,detail) VALUES(?,?,?)').run(t,a,d||null);}
function settings(db,t){db.prepare('INSERT OR IGNORE INTO automation_settings(tenant_id) VALUES(?)').run(t);
 const r=db.prepare('SELECT daily_ceiling,ai_spend_cap_cents,weekdays_only,contact_type FROM automation_settings WHERE tenant_id=?').get(t);
 return{daily_ceiling:r.daily_ceiling,ai_spend_cap_cents:r.ai_spend_cap_cents,ai_spend_cap:'TBD',weekdays_only:!!r.weekdays_only,contact_type:r.contact_type,defaults:true};}
function list(db,t){return{switches:switches(),settings:settings(db,t),
 instructions:db.prepare("SELECT * FROM automation_instructions WHERE tenant_id=? AND status!='removed' ORDER BY id").all(t),
 pool:db.prepare("SELECT p.*,i.words FROM automation_pool_items p JOIN automation_instructions i ON i.id=p.instruction_id WHERE p.tenant_id=? AND p.status='pooled' ORDER BY p.id").all(t)};}
function addInstruction(db,t,words){words=String(words||'').trim();if(!words||words.length>500)throw Object.assign(new Error('words required'),{code:'bad_words'});
 const r=db.prepare('INSERT INTO automation_instructions(tenant_id,words) VALUES(?,?)').run(t,words);audit(db,t,'instruction_add',words);
 return db.prepare('SELECT * FROM automation_instructions WHERE id=?').get(r.lastInsertRowid);}
function setInstruction(db,t,id,status,words){const cur=db.prepare('SELECT * FROM automation_instructions WHERE id=? AND tenant_id=?').get(id,t);if(!cur)return null;
 if(words!==undefined){const w=String(words).trim();if(!w)throw Object.assign(new Error('words required'),{code:'bad_words'});
  db.prepare("UPDATE automation_instructions SET words=?,version=version+1,status='paused',updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?").run(w,id);audit(db,t,'instruction_edit',w);}
 else if(['paused','active','removed'].includes(status)){db.prepare('UPDATE automation_instructions SET status=? WHERE id=?').run(status,id);audit(db,t,'instruction_'+status,String(id));}
 return db.prepare('SELECT * FROM automation_instructions WHERE id=?').get(id);}
function decidePool(db,t,id,action,env=process.env){if(!switches(env).master)return{ok:false,error:'automation_off',detail:'Master switch off: nothing executes.'};
 if(!['kept','discarded'].includes(action))return{ok:false,error:'bad_action'};
 const r=db.prepare("UPDATE automation_pool_items SET status=?,decided_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND tenant_id=? AND status='pooled'").run(action,id,t);
 if(!r.changes)return{ok:false,error:'already_decided_or_not_found'};audit(db,t,'pool_'+action,String(id));return{ok:true,status:action};}
function houseOnly(houseId){return function(req,res,next){if(!req.tenant||req.tenant.id!==houseId)return res.status(403).json({ok:false,error:'house_only'});return next();};}
function spendCapAllowsRun(s){return s&&Number.isInteger(s.ai_spend_cap_cents)&&s.ai_spend_cap_cents>0;}
module.exports={switches,settings,list,addInstruction,setInstruction,decidePool,spendCapAllowsRun,houseOnly};
