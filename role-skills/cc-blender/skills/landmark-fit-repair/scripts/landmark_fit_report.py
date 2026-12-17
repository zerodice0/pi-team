#!/usr/bin/env python3
from __future__ import annotations
import argparse,json,math
from pathlib import Path

def load(p):
    with open(p) as f: return json.load(f)

def point(item):
    """(x, y) of a landmark given as {'x','y'} or {'xy':[x,y]}; raises on anything that is not two numbers."""
    xy=[item['x'],item['y']] if 'x' in item and 'y' in item else item.get('xy')
    if not isinstance(xy,(list,tuple)) or len(xy)!=2 or any(isinstance(v,bool) or not isinstance(v,(int,float)) for v in xy):
        raise ValueError(f"landmark {item.get('name')!r} needs numeric x,y or xy")
    return float(xy[0]),float(xy[1])

def pts(data):
    """{(view, name): item}. Duplicate keys and unnamed landmarks raise instead of silently overwriting."""
    out={}
    for item in data.get('landmarks',[]):
        name=item.get('name')
        if not isinstance(name,str) or not name: raise ValueError(f'landmark without a name: {item}')
        key=(item.get('view','front'),name)
        if key in out: raise ValueError(f'duplicate landmark {key[1]!r} in view {key[0]!r}')
        out[key]=item
    return out

def compare(s,p,tolerance_px=12):
    """Compare source and product landmark dicts from pts(). Deltas are product minus source.

    A source landmark's own `tolerance_px` overrides the default. A missing product landmark, a non-finite
    product value or a distance over tolerance fails; product landmarks absent from the source are listed as extras.
    """
    rows=[]
    for key,sv in sorted(s.items()):
        sx,sy=point(sv)
        if not (math.isfinite(sx) and math.isfinite(sy)): raise ValueError(f'source landmark {key[1]!r} in {key[0]!r} is not finite')
        tol=sv.get('tolerance_px',tolerance_px)
        if isinstance(tol,bool) or not isinstance(tol,(int,float)) or not math.isfinite(tol) or tol<=0: raise ValueError(f'tolerance_px of {key[1]!r} must be a positive finite number')
        pv=p.get(key)
        if not pv:
            rows.append({'view':key[0],'name':key[1],'status':'missing_product','pass':False})
            continue
        try: px,py=point(pv)
        except ValueError: px=py=math.nan
        if not (math.isfinite(px) and math.isfinite(py)):
            rows.append({'view':key[0],'name':key[1],'status':'invalid_product','pass':False,'source':[sx,sy]})
            continue
        dx=px-sx; dy=py-sy; d=math.hypot(dx,dy)
        rows.append({'view':key[0],'name':key[1],'status':'ok' if d<=tol else 'out_of_tolerance','source':[sx,sy],'product':[px,py],'delta_px':[dx,dy],'distance_px':d,'tolerance_px':tol,'pass':d<=tol,'proposed_action':f"move recipe/control point '{key[1]}' by {-dx:.2f},{-dy:.2f} px in {key[0]} view"})
    for key in sorted(set(p)-set(s)):
        rows.append({'view':key[0],'name':key[1],'status':'extra_product','pass':True})
    return rows

def main():
    ap=argparse.ArgumentParser(); ap.add_argument('--source',required=True); ap.add_argument('--product',required=True); ap.add_argument('--out',required=True); ap.add_argument('--tolerance-px',type=float,default=12)
    args=ap.parse_args()
    if not (math.isfinite(args.tolerance_px) and args.tolerance_px>0): ap.error('--tolerance-px must be a positive finite number')
    s=pts(load(args.source)); p=pts(load(args.product))
    if not s: ap.error('source has no landmarks; an empty source would pass every product')
    rows=compare(s,p,args.tolerance_px)
    rep={'schema':'landmark_fit_report.v1','source':args.source,'product':args.product,'tolerance_px':args.tolerance_px,'all_pass':all(r['pass'] for r in rows),'landmarks':rows}
    Path(args.out).parent.mkdir(parents=True,exist_ok=True); Path(args.out).write_text(json.dumps(rep,indent=2),encoding='utf-8')
    print(json.dumps({'landmarks':len(rows),'all_pass':rep['all_pass']},indent=2))
if __name__=='__main__': main()
