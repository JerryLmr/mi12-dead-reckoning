// Géométrie du PG1, adaptée de wgfy0425-sommet/MI12-Projet (master, 2026-12-04).
// Source: src/map/pg1Plan.ts ; échelle corrigée 35,5 m pour 240 px.
export type Pt={x:number;y:number};
export type Shape={kind:'poly';pts:Pt[];role:'building'|'hall'|'corridor'}|{kind:'circle';c:Pt;r:number;role:'building'};
const SCALE=35.5/240, X0=258,Y1=1352;
const toM=([x,y]:[number,number]):Pt=>({x:(x-X0)*SCALE,y:(Y1-y)*SCALE});
const poly=(a:[number,number][],role:'building'|'hall'|'corridor'):Shape=>({kind:'poly',pts:a.map(toM),role});
const circle=(p:[number,number],r:number):Shape=>({kind:'circle',c:toM(p),r:r*SCALE,role:'building'});
export const PG1={
 widthM:(830-X0)*SCALE,heightM:(Y1-520)*SCALE,
 shapes:[
 circle([720,1028],72),circle([365,1245],95),
 poly([[358,533],[505,533],[527,540],[655,628],[655,783],[610,783],[610,748],[455,655],[358,655]],'building'),
 poly([[363,783],[737,783],[737,895],[363,895]],'building'),
 poly([[418,977],[607,1022],[612,1095],[410,1068]],'building'),
 poly([[630,1028],[818,1028],[818,1108],[632,1108]],'building'),
 poly([[430,1175],[505,1160],[518,1222],[450,1290]],'building'),
 poly([[612,895],[632,895],[632,1108],[612,1095]],'corridor'),
 poly([[520,1093],[612,1095],[632,1108],[632,1222],[518,1222],[500,1185],[522,1150]],'hall'),
 ] as Shape[],
 labels:[{p:toM([320,600]),t:'I'},{p:toM([330,845]),t:'J'},{p:toM([375,1035]),t:'K'},{p:toM([290,1135]),t:'L'},{p:toM([575,1135]),t:'Accueil'}],
 start:(()=>{let p=toM([632,1222]);return {x:p.x-0.5,y:p.y+0.5}})(),
 // Plan-top bearing (magnetic), from classmate's planConfig.ts.
 northOffsetMagDeg:33,
};
// Converts east/north displacements to the source plan coordinate axes.
export function enToPlan(p:Pt):Pt {let a=PG1.northOffsetMagDeg*Math.PI/180;return {x:p.x*Math.cos(a)-p.y*Math.sin(a),y:p.x*Math.sin(a)+p.y*Math.cos(a)}}
