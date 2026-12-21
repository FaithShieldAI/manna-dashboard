'use strict';
// Mount inside agents router AFTER its gates: router.use(houseOnly); router.use(requireRole('admin')); then router.use('/automation',require('./automationStepA'));
// Defense in depth: this router re-checks house tenant itself, so a non-house admin gets 403 even if mounted wrong.
const express=require('express');const{db}=require('../db');const A=require('../lib/agents/automationStepA');const HOUSE=1;
const r=express.Router();r.use(A.houseOnly(HOUSE));
r.get('/',(req,res)=>res.json({ok:true,...A.list(db,HOUSE)}));
r.post('/instructions',(req,res)=>{try{res.status(201).json({ok:true,instruction:A.addInstruction(db,HOUSE,(req.body||{}).words)});}catch(e){res.status(400).json({ok:false,error:e.code||'bad'});}});
r.patch('/instructions/:id',(req,res)=>{try{const x=A.setInstruction(db,HOUSE,+req.params.id,(req.body||{}).status,(req.body||{}).words);if(!x)return res.status(404).json({ok:false,error:'not_found'});res.json({ok:true,instruction:x});}catch(e){res.status(400).json({ok:false,error:e.code||'bad'});}});
r.post('/pool/:id/:action',(req,res)=>{const x=A.decidePool(db,HOUSE,+req.params.id,req.params.action==='approve'?'kept':'discarded');res.status(x.ok?200:409).json(x);});
module.exports=r;
