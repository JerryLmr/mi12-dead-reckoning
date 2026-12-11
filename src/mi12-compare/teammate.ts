// Adapted from wgfy0425-sommet/MI12-Projet, src/pdr/{config,stepDetector,stepLength,heading}.js
// Own detector: baseline MA(50), dyn MA(5), 3-sample peak, 320 ms grouping.
// Own cadence: median(last 4 intervals), L = k*(0.265+0.25*f), k=1 by default.
// Own heading: circular vector exponential filter alpha=.2, sample history at peak timestamp.
import type {Pt} from './pg1';
const RAD=Math.PI/180;
const clamp=(v:number,lo:number,hi:number)=>Math.max(lo,Math.min(hi,v));
const norm=(v:number)=>(v%360+360)%360;
class MA {
 b:number[]=[];sum=0;constructor(readonly max:number){}
 push(v:number){this.b.push(v);this.sum+=v;if(this.b.length>this.max)this.sum-=this.b.shift()!;return this.sum/this.b.length}
}
export type TeammateStep={t:number;heading:number;length:number;frequency:number;pos:Pt;amplitude:number};
export class TeammatePdr {
 grav=new MA(50);smooth=new MA(5);prev2=0;prev1=0;prev1T=0;valid=0;
 pending=false;startT=0;peakT=0;amplitude=0;
 steps:TeammateStep[]=[];freqIntervals:number[]=[];lastT:number|null=null;
 hx=0;hy=0;headingReady=false;history:{t:number;deg:number}[]=[];
 pos:Pt={x:0,y:0};
 constructor(public k=1){}
 reset(){Object.assign(this,new TeammatePdr(this.k))}
 heading(deg:number,t:number){
  const sn=Math.sin(deg*RAD),cs=Math.cos(deg*RAD);
  if(!this.headingReady){this.hy=sn;this.hx=cs;this.headingReady=true}
  else {this.hy+=0.2*(sn-this.hy);this.hx+=0.2*(cs-this.hx)}
  const sm=norm(Math.atan2(this.hy,this.hx)/RAD);
  this.history.push({t,deg:sm});if(this.history.length>128)this.history.shift();
 }
 at(t:number):number|null {
  for(let i=this.history.length-1;i>=0;i--)if(this.history[i].t<=t)return this.history[i].deg;
  return this.history.length?this.history[0].deg:null;
 }
 close():TeammateStep|null {
  this.pending=false;
  const h=this.at(this.peakT);if(h===null)return null;
  if(this.lastT!==null){const dt=this.peakT-this.lastT;
   if(dt>1500)this.freqIntervals=[];
   else if(dt>=400){this.freqIntervals.push(dt);if(this.freqIntervals.length>4)this.freqIntervals.shift()}
  }
  this.lastT=this.peakT;
  let f=1.8;
  if(this.freqIntervals.length){const a=[...this.freqIntervals].sort((a,b)=>a-b);const n=a.length;const mid=n>>1;f=1000/(n%2?a[mid]:(a[mid-1]+a[mid])/2)}
  f=clamp(f,1,2.5);
  const length=clamp(this.k*(0.265+0.25*f),0.4,1.1);
  this.pos={x:this.pos.x+length*Math.sin(h*RAD),y:this.pos.y+length*Math.cos(h*RAD)};
  const step={t:this.peakT,heading:h,length,frequency:f,pos:{...this.pos},amplitude:this.amplitude};
  this.steps.push(step);return step;
 }
 sample(x:number,y:number,z:number,t:number):TeammateStep|null {
  const n=Math.hypot(x,y,z),base=this.grav.push(n),s=this.smooth.push(n-base);
  let result:TeammateStep|null=null;
  if(this.grav.b.length===50){
   this.valid++;
   if(this.valid>=3&&this.prev1>this.prev2&&this.prev1>=s&&this.prev1>0.15){
    // anchor is first peak (V2_ANCHOR: 'first').
    if(this.pending&&this.prev1T-this.startT>=320) result=this.close();
    if(!this.pending){this.pending=true;this.startT=this.prev1T;this.peakT=this.prev1T;this.amplitude=this.prev1}
    else if(this.prev1>this.amplitude){this.peakT=this.prev1T;this.amplitude=this.prev1}
   }
  }
  if(this.pending&&t-this.startT>=320)result=this.close();
  this.prev2=this.prev1;this.prev1=s;this.prev1T=t;
  return result;
 }
}
