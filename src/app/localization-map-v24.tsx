import {Accelerometer} from 'expo-sensors';
import * as Location from 'expo-location';
import React,{useEffect,useRef,useState} from 'react';
import {Alert,Pressable,ScrollView,Share,StyleSheet,Text,View} from 'react-native';
import Svg,{Circle,Line,Polygon,Polyline,Text as SvgText} from 'react-native-svg';
import {PG1,enToPlan,type Pt} from '../mi12-compare/pg1';
import {TeammatePdr} from '../mi12-compare/teammate';

// Four variants of our V2.3 share one step detector; E uses the other project's
// independent detector, cadence and compass filter on the SAME raw data stream.
const Z:Pt={x:0,y:0};
const RAD=Math.PI/180;
const norm=(a:number)=>(a%360+360)%360;
const diff=(a:number,b:number)=>((a-b+540)%360)-180;
const clamp=(v:number,a:number,b:number)=>Math.min(b,Math.max(a,v));
const mean=(a:number[]):number|null=>{
 if(!a.length)return null;
 const s=a.reduce((n,v)=>n+Math.sin(v*RAD),0),c=a.reduce((n,v)=>n+Math.cos(v*RAD),0);
 return Math.hypot(s,c)<1e-8?null:norm(Math.atan2(s,c)/RAD);
};
const move=(p:Pt,l:number,h:number):Pt=>({x:p.x+l*Math.sin(h*RAD),y:p.y+l*Math.cos(h*RAD)});
const d=(p:Pt)=>Math.hypot(p.x,p.y);
const f=(v:number,n=2)=>v.toFixed(n);
type Model='A'|'B'|'C'|'D'|'E';
type OurStep={n:number;t:number;dt:number|null;cadence:number;len:number;raw:number;adaptive:number;mode:string;A:Pt;B:Pt;C:Pt;D:Pt};
const colors:Record<Model,string>={A:'#2563eb',B:'#16a34a',C:'#d97706',D:'#dc2626',E:'#9333ea'};
const labels:Record<Model,string>={
 A:'A · Nous : Fixe + Raw',B:'B · Nous : Cadence + Raw',
 C:'C · Nous : Fixe + Adaptatif',D:'D · Nous : Cadence + Adaptatif',
 E:'E · Autre projet : Détection + Cadence + Cap filtré',
};
const models:Model[]=['A','B','C','D','E'];
const defaultVisible:Record<Model,boolean>={A:true,B:false,C:false,D:true,E:true};

type OurState={
 acc:number[];armed:boolean;last:number|null;cadence:number|null;
 samples:number[];prevStep:number|null;prevRaw:number|null;recent:number[];hold:number;
 A:Pt;B:Pt;C:Pt;D:Pt;steps:OurStep[];
};
const newOur=():OurState=>({acc:[],armed:true,last:null,cadence:null,samples:[],prevStep:null,prevRaw:null,recent:[],hold:0,A:{...Z},B:{...Z},C:{...Z},D:{...Z},steps:[]});
function ours(acc:{x:number;y:number;z:number},t:number,heading:number,s:OurState):OurStep|null {
 s.acc.push(Math.hypot(acc.x,acc.y,acc.z)-1);if(s.acc.length>5)s.acc.shift();
 const sm=s.acc.reduce((a,b)=>a+b,0)/s.acc.length;
 if(sm<=0.02)s.armed=true;
 if(!s.armed||sm<0.12||(s.last!==null&&t-s.last<330))return null;
 const dt=s.last===null?null:t-s.last;s.last=t;s.armed=false;
 let cad=s.cadence??1.8;
 if(dt!==null&&dt>0&&dt<1200){
  const obs=clamp(1000/dt,0.6,3);
  cad=s.cadence===null?obs:0.75*s.cadence+0.25*obs;s.cadence=cad;
 }
 const len=clamp(0.7+0.18*(cad-1.8),0.45,0.95);
 const perStep=mean(s.samples)??heading;const count=s.samples.length;s.samples=[];
 s.recent.push(perStep);if(s.recent.length>3)s.recent.shift();
 let smooth=mean(s.recent)??perStep;
 const turnDelta=s.prevStep===null?0:Math.abs(diff(perStep,s.prevStep));
 const rawDelta=s.prevRaw===null?0:Math.abs(diff(heading,s.prevRaw));
 const pause=count>0&&dt!==null&&dt>=1200&&s.prevRaw!==null&&rawDelta>=12;
 const turning=count>0&&s.prevStep!==null&&(turnDelta>=12||pause);
 s.prevStep=perStep;s.prevRaw=heading;
 if(turning)s.hold=2;
 if(pause){s.recent=[heading];smooth=heading;}
 const adaptive=pause?heading:s.hold>0?perStep:smooth;
 const mode=pause?'reprise':s.hold>0?'virage':'lissage';
 if(s.hold>0)s.hold--;
 s.A=move(s.A,0.7,heading);s.B=move(s.B,len,heading);
 s.C=move(s.C,0.7,adaptive);s.D=move(s.D,len,adaptive);
 const row={n:s.steps.length+1,t,dt,cadence:cad,len,raw:heading,adaptive,mode,A:{...s.A},B:{...s.B},C:{...s.C},D:{...s.D}};
 s.steps.push(row);return row;
}

// 2D plan widget. Both projects' trajectories are transformed from east/north into
// the same (right/up) plan axes; tapping chooses a common start in plan meters.
function PlanView({tracks,start,canPick,onPick,visible}:{
 tracks:Record<Model,Pt[]>;start:Pt;canPick:boolean;onPick:(p:Pt)=>void;visible:Record<Model,boolean>;
}){
 const [size,setSize]=useState({w:320,h:390});
 const [zoom,setZoom]=useState(1);
 const aspect=PG1.widthM/PG1.heightM;
 const w=Math.min(size.w,size.h*aspect),h=w/aspect;
 const cx=clamp(start.x,PG1.widthM/(2*zoom),PG1.widthM-PG1.widthM/(2*zoom));
 const cy=clamp(start.y,PG1.heightM/(2*zoom),PG1.heightM-PG1.heightM/(2*zoom));
 const vw=PG1.widthM/zoom,vh=PG1.heightM/zoom;
 const vx=zoom===1?0:cx-vw/2,vy=zoom===1?0:PG1.heightM-cy-vh/2;
 const mapY=(p:Pt)=>PG1.heightM-p.y;
 const coords=(points:Pt[])=>points.map(p=>`${p.x},${mapY(p)}`).join(' ');
 const abs=(p:Pt):Pt=>({x:start.x+enToPlan(p).x,y:start.y+enToPlan(p).y});
 return <View style={styles.mapBlock}>
  <View style={{flexDirection:'row',justifyContent:'space-between',alignItems:'center',paddingHorizontal:6}}>
   <Text style={{fontWeight:'700'}}>Plan PG1 · Bâtiments I/J/K/L</Text>
   <View style={{flexDirection:'row',gap:6}}>
    {[1,1.5,2].map(z=><Pressable key={z} style={[styles.zoom,zoom===z&&{backgroundColor:'#dbeafe'}]} onPress={()=>setZoom(z)}><Text>{z}×</Text></Pressable>)}
   </View>
  </View>
  <View onLayout={e=>setSize({w:e.nativeEvent.layout.width,h:e.nativeEvent.layout.height})} style={{height:440,alignItems:'center',justifyContent:'center'}}>
   <Pressable disabled={!canPick} onPress={e=>{
    const p=e.nativeEvent;
    onPick({x:clamp(vx+(p.locationX/w)*vw,0,PG1.widthM),y:clamp(PG1.heightM-(vy+(p.locationY/h)*vh),0,PG1.heightM)});
   }} style={{width:w,height:h,backgroundColor:'#f6f7fa'}}>
    <Svg width={w} height={h} viewBox={`${vx} ${vy} ${vw} ${vh}`}>
     {PG1.shapes.map((s,i)=>s.kind==='circle'?<Circle key={i} cx={s.c.x} cy={mapY(s.c)} r={s.r} fill="#e5e7eb" stroke="#94a3b8" strokeWidth={0.25}/>:<Polygon key={i} points={coords(s.pts)} fill={s.role==='building'?'#e5e7eb':'#fef3c7'} stroke="#94a3b8" strokeWidth={0.25}/>)}
     {PG1.labels.map((l,i)=><SvgText key={i} x={l.p.x} y={mapY(l.p)} fill="#475569" fontSize={3.5} textAnchor="middle">{l.t}</SvgText>)}
     <Line x1={PG1.widthM-17} x2={PG1.widthM-7} y1={PG1.heightM-3} y2={PG1.heightM-3} stroke="#334155" strokeWidth={0.5}/>
     <SvgText x={PG1.widthM-12} y={PG1.heightM-5} fontSize={2.2} textAnchor="middle">10 m</SvgText>
     {models.map(k=>visible[k]&&tracks[k].length>1?<Polyline key={k} points={coords(tracks[k].map(abs))} fill="none" stroke={colors[k]} strokeWidth={0.65} strokeLinecap="round" strokeLinejoin="round"/>:null)}
     <Circle cx={start.x} cy={mapY(start)} r={1.6} fill="#22c55e" stroke="white" strokeWidth={0.4}/>
     {models.map(k=>{const a=tracks[k];if(!visible[k]||a.length<2)return null;const p=abs(a[a.length-1]);return <Circle key={k} cx={p.x} cy={mapY(p)} r={1.2} fill={colors[k]} stroke="white" strokeWidth={0.25}/>})}
    </Svg>
   </Pressable>
  </View>
  <Text style={styles.hint}>{canPick?'Touchez le plan pour déplacer le départ (avant Start).':'Carte verrouillée après Start · Reset pour changer le départ.'}  ·  Plan schématique, orientation magnétique du haut : 33°.</Text>
 </View>;
}

export default function LocalizationMapV24(){
 const [status,setStatus]=useState('Initialisation des capteurs…');
 const [heading,setHeading]=useState<number|null>(null);
 const headingRef=useRef<number|null>(null);
 const running=useRef(false);const [active,setActive]=useState(false);
 const [start,setStart]=useState<Pt>({...PG1.start});
 const [visible,setVisible]=useState<Record<Model,boolean>>({...defaultVisible});
 const state=useRef<OurState>(newOur());
 const other=useRef<TeammatePdr>(new TeammatePdr());
 const [rev,setRev]=useState(0);
 const [startedAt,setStartedAt]=useState<number|null>(null),[endedAt,setEndedAt]=useState<number|null>(null);
 const last=state.current.steps.at(-1);
 const tracks:Record<Model,Pt[]>={
  A:[Z,...state.current.steps.map(r=>r.A)],B:[Z,...state.current.steps.map(r=>r.B)],
  C:[Z,...state.current.steps.map(r=>r.C)],D:[Z,...state.current.steps.map(r=>r.D)],
  E:[Z,...other.current.steps.map(r=>r.pos)],
 };
 function reset(){running.current=false;setActive(false);state.current=newOur();other.current=new TeammatePdr();setStartedAt(null);setEndedAt(null);setRev(v=>v+1);setStatus('Prêt pour un nouvel essai');}
 function startRun(){
  if(headingRef.current===null){Alert.alert('Cap indisponible','Attendez une mesure de la boussole iOS.');return}
  reset();const now=Date.now();other.current.heading(headingRef.current,now);setStartedAt(now);running.current=true;setActive(true);setStatus('Comparaison en cours : deux détecteurs indépendants');
 }
 function stopRun(){running.current=false;setActive(false);setEndedAt(Date.now());setStatus('Essai terminé · Exportez les données avant Reset');}
 useEffect(()=>{
  let alive=true;let accSub:ReturnType<typeof Accelerometer.addListener>|undefined;
  let headingSub:Location.LocationSubscription|undefined;
  (async()=>{
   try{
    if(!await Accelerometer.isAvailableAsync()){setStatus('Accéléromètre indisponible');return}
    const perm=await Location.requestForegroundPermissionsAsync();if(!alive)return;
    if(!perm.granted){setStatus('Permission localisation refusée');return}
    headingSub=await Location.watchHeadingAsync(({magHeading})=>{
     if(!alive||!Number.isFinite(magHeading)||magHeading<0)return;
     const h=norm(magHeading),now=Date.now();headingRef.current=h;setHeading(h);
     if(running.current){state.current.samples.push(h);other.current.heading(h,now)}
    });
    Accelerometer.setUpdateInterval(20);
    accSub=Accelerometer.addListener(a=>{
     if(!alive||!running.current)return;
     const t=Date.now(),h=headingRef.current;
     if(h===null)return;
     const x=ours(a,t,h,state.current);
     const y=other.current.sample(a.x,a.y,a.z,t);
     if(x||y)setRev(v=>v+1);
    });
    setStatus('Prêt · Choisissez le départ sur le plan, puis Start');
   }catch(e){if(alive)setStatus('Erreur capteurs : '+String(e))}
  })();
  return()=>{alive=false;running.current=false;accSub?.remove();headingSub?.remove()};
 },[]);
 async function shareCsv(){
  if(!state.current.steps.length&&!other.current.steps.length){Alert.alert('Aucune donnée','Effectuez un essai.');return}
  const rows=['Projet,Modele,Pas,Temps_ms,Intervalle_ms,Cadence_Hz,Longueur_m,Cap_deg,X_est_m,Y_nord_m,Depart_plan_x_m,Depart_plan_y_m'];
  for(const s of state.current.steps){
   for(const k of ['A','B','C','D'] as const){
    const p=s[k],L=(k==='A'||k==='C'?0.7:s.len),H=(k==='A'||k==='B'?s.raw:s.adaptive);
    rows.push(['Nous',k,s.n,s.t,s.dt??'',f(s.cadence,4),f(L,4),f(H,4),f(p.x,4),f(p.y,4),f(start.x,4),f(start.y,4)].join(','));
   }
  }
  other.current.steps.forEach((s,i)=>rows.push(['AutreProjet','E',i+1,s.t,'',f(s.frequency,4),f(s.length,4),f(s.heading,4),f(s.pos.x,4),f(s.pos.y,4),f(start.x,4),f(start.y,4)].join(',')));
  try{await Share.share({title:'MI12 · Comparaison PDR sur plan PG1',message:rows.join('\n')})}catch(e){Alert.alert('Export impossible',String(e))}
 }
 const nO=state.current.steps.length,nE=other.current.steps.length;
 const totals:{[key in Model]:number}={A:nO*.7,B:state.current.steps.reduce((s,v)=>s+v.len,0),C:nO*.7,D:state.current.steps.reduce((s,v)=>s+v.len,0),E:other.current.steps.reduce((s,v)=>s+v.length,0)};
 const ends:Record<Model,Pt>={A:last?.A??Z,B:last?.B??Z,C:last?.C??Z,D:last?.D??Z,E:other.current.steps.at(-1)?.pos??Z};
 return <ScrollView contentContainerStyle={styles.root}>
  <Text style={styles.title}>MI12 · Comparaison de deux PDR</Text>
  <Text style={styles.hint}>Même acquisition · Notre V2.3 (A–D) / autre projet (E) · plan PG1 local</Text>
  <Text style={styles.status}>{status} · Cap {heading===null?'--':f(heading,1)+'°'}</Text>
  <View style={styles.legend}>
   {models.map(k=><Pressable key={k} onPress={()=>setVisible(v=>({...v,[k]:!v[k]}))} style={styles.legendItem}>
    <Text style={{color:colors[k],fontWeight:'700'}}>{visible[k]?'☑':'☐'} {labels[k]}</Text>
   </Pressable>)}
  </View>
  <PlanView tracks={tracks} start={start} canPick={!active&&nO===0&&nE===0} onPick={setStart} visible={visible}/>
  <Text style={styles.hint}>Départ plan : ({f(start.x)}, {f(start.y)}) m · Défaut PG1 disponible par Reset du départ.</Text>
  <Pressable disabled={active||nO>0||nE>0} style={[styles.small, (active||nO>0||nE>0)&&styles.disabled]} onPress={()=>setStart({...PG1.start})}><Text>Départ PG1 par défaut</Text></Pressable>
  <View style={styles.controls}>
   <Pressable disabled={active} onPress={startRun} style={[styles.button,{backgroundColor:'#15803d'},active&&styles.disabled]}><Text style={styles.buttonText}>Start</Text></Pressable>
   <Pressable disabled={!active} onPress={stopRun} style={[styles.button,{backgroundColor:'#dc2626'},!active&&styles.disabled]}><Text style={styles.buttonText}>Stop</Text></Pressable>
   <Pressable onPress={reset} style={[styles.button,{backgroundColor:'#475569'}]}><Text style={styles.buttonText}>Reset</Text></Pressable>
  </View>
  <View style={styles.panel}>
   <Text style={{fontSize:16,fontWeight:'700'}}>Résultats · Modèles indépendants</Text>
   <Text>Nos pas : {nO} · Autre détecteur : {nE} · Écart : {nE-nO}</Text>
   <Text>Durée : {startedAt===null?'--':f(((endedAt??Date.now())-startedAt)/1000,1)+' s'}</Text>
   {models.map(k=><Text key={k} style={{color:colors[k],fontSize:13}}>{k} · {k==='E'?'Autre projet':k==='A'?'Fixe/Raw':k==='B'?'Cadence/Raw':k==='C'?'Fixe/Adaptatif':'Cadence/Adaptatif'} : {f(totals[k])} m · fermeture {f(d(ends[k]))} m</Text>)}
   <Text style={styles.hint}>La fermeture est significative seulement si le parcours se termine exactement au départ. Deux détecteurs peuvent produire un nombre de pas différent : c'est volontaire.</Text>
  </View>
  <Pressable onPress={()=>void shareCsv()} style={[styles.button,{backgroundColor:'#0f766e'}]}><Text style={styles.buttonText}>Partager CSV · A–E</Text></Pressable>
  <Text style={styles.hint}>Source du plan et de l'algorithme E : wgfy0425-sommet/MI12-Projet (master, 2026-12-04). Plan basé sur le plan d'évacuation PG1 et ajustement cadastral (35,5 m). Validation sur iPhone nécessaire avant comparaison expérimentale.</Text>
 </ScrollView>
}
const styles=StyleSheet.create({
 root:{padding:12,paddingBottom:50,gap:12,backgroundColor:'#f8fafc'},title:{fontSize:20,fontWeight:'700',color:'#0f172a'},
 hint:{color:'#64748b',fontSize:12},status:{color:'#334155',fontSize:13},legend:{backgroundColor:'#fff',borderRadius:10,padding:12,gap:6},
 legendItem:{paddingVertical:4},mapBlock:{backgroundColor:'white',borderRadius:10,padding:8,gap:4},zoom:{paddingHorizontal:9,paddingVertical:5,borderRadius:6,backgroundColor:'#e2e8f0'},
 controls:{flexDirection:'row',gap:8},button:{flex:1,borderRadius:9,paddingVertical:13,alignItems:'center',justifyContent:'center'},buttonText:{color:'white',fontWeight:'700'},
 disabled:{opacity:.4},small:{backgroundColor:'#e2e8f0',borderRadius:8,padding:8,alignItems:'center'},panel:{backgroundColor:'white',borderRadius:10,padding:12,gap:7},
});
