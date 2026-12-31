#!/usr/bin/env python3
from __future__ import annotations
import argparse, json
from pathlib import Path
import cv2
import numpy as np

VIEWS=('front','side','back','top')
CENTER_TOLERANCE=(15,1000)  # 1.5% of the image width / height
FRONT_SIZE_TOLERANCE=(3,100)  # front view: 3% of the reference bbox size
OTHER_SIZE_TOLERANCE=(5,100)  # every other view: 5%

def size_tolerance(view):
    return FRONT_SIZE_TOLERANCE if view=='front' else OTHER_SIZE_TOLERANCE

def load_mask(path: Path, mode: str):
    img=cv2.imread(str(path), cv2.IMREAD_UNCHANGED)
    if img is None: raise RuntimeError(f'cannot read {path}')
    if img.dtype==np.uint16: img=(img//257).astype(np.uint8)
    if img.dtype!=np.uint8: raise RuntimeError(f'{path}: unsupported pixel type {img.dtype}')
    rgb=cv2.cvtColor(img[:,:,:3], cv2.COLOR_BGR2RGB) if img.ndim==3 else cv2.cvtColor(img, cv2.COLOR_GRAY2RGB)
    hsv=cv2.cvtColor(rgb, cv2.COLOR_RGB2HSV)
    h,w=rgb.shape[:2]
    if mode=='wire_black':
        # Dark construction/object lines; exclude saturated guide colors by saturation/value and remove label area via largest component.
        m=((hsv[:,:,2] < 155) & (hsv[:,:,1] < 100)).astype('uint8')*255
        m=cv2.morphologyEx(m, cv2.MORPH_CLOSE, np.ones((3,3),np.uint8))
        n, labels, stats, _ = cv2.connectedComponentsWithStats(m, 8)
        keep=np.zeros_like(m)
        # Keep largest non-label component by area; this is the object line network.
        comps=[]
        for i in range(1,n):
            x,y,bw,bh,area=stats[i]
            if area < 50: continue
            # reject bottom labels and tiny text fragments
            if y > h*0.88 and bh < h*0.08: continue
            comps.append((area,i))
        if comps:
            _,idx=max(comps)
            keep[labels==idx]=255
        m=keep
    elif mode=='bright':
        gray=cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
        m=(gray > 24).astype('uint8')*255
        # Keep all bright body pixels but remove tiny speckles.
        m=cv2.morphologyEx(m, cv2.MORPH_OPEN, np.ones((3,3),np.uint8))
    elif mode=='alpha' and img.ndim==3 and img.shape[2]==4:
        m=(img[:,:,3]>8).astype('uint8')*255
    else:
        gray=cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
        _,m=cv2.threshold(gray,0,255,cv2.THRESH_BINARY+cv2.THRESH_OTSU)
    return rgb, m>0

def bbox(m):
    ys,xs=np.where(m)
    if len(xs)==0: return None
    return [int(xs.min()), int(ys.min()), int(xs.max()-xs.min()+1), int(ys.max()-ys.min()+1)]

def centroid(m):
    ys,xs=np.where(m)
    if len(xs)==0: return None
    return [float(xs.mean()), float(ys.mean())]

def measure(ref, ren, view=None):
    """Compare two boolean masks of one view. Returns (report, overlay or None).

    Signed deltas are render minus reference. Tolerances are checked with integer arithmetic so a value exactly on the
    limit passes. A size mismatch, an empty mask or a mask that covers the frame edge
    (background taken for the subject) is an error: no metrics, no pass.
    """
    h,w=ref.shape[:2]
    rep={'image_size':[w,h],'view':view,'errors':[]}
    if ref.shape!=ren.shape:
        rep['errors'].append(f'size mismatch: reference {w}x{h}, render {ren.shape[1]}x{ren.shape[0]}')
    for label,m in (('reference',ref),('render',ren)):
        if not m.any(): rep['errors'].append(f'{label} mask is empty')
        elif np.concatenate([m[0],m[-1],m[:,0],m[:,-1]]).mean() > 0.9: rep['errors'].append(f'{label} mask covers the frame edge')
    if rep['errors']:
        rep['pass']=False
        return rep, None
    br, bn=bbox(ref), bbox(ren); cr, cn=centroid(ref), centroid(ren)
    inter=int(np.logical_and(ref,ren).sum()); union=int(np.logical_or(ref,ren).sum())
    num,den=size_tolerance(view)
    cnum,cden=CENTER_TOLERANCE
    rep.update({'reference_bbox':br,'render_bbox':bn,'reference_centroid':cr,'render_centroid':cn,
         'iou':inter/union,
         'reference_foreground_ratio':float(ref.mean()),'render_foreground_ratio':float(ren.mean()),
         'bbox_edge_delta_px':{'left':bn[0]-br[0],'right':bn[0]+bn[2]-br[0]-br[2],'top':bn[1]-br[1],'bottom':bn[1]+bn[3]-br[1]-br[3]},
         'pixel_delta':{'missing_px':int(ref.sum())-inter,'extra_px':int(ren.sum())-inter,'missing_ratio':(int(ref.sum())-inter)/int(ref.sum()),'extra_ratio':(int(ren.sum())-inter)/int(ren.sum())},
         'centroid_drift_px':[cn[0]-cr[0], cn[1]-cr[1]],
         'bbox_center_drift_px':[(bn[0]+bn[2]/2)-(br[0]+br[2]/2),(bn[1]+bn[3]/2)-(br[1]+br[3]/2)],
         'bbox_size_ratio':[bn[2]/br[2], bn[3]/br[3]],
         'bbox_size_error_ratio':[(bn[2]-br[2])/br[2], (bn[3]-br[3])/br[3]],
         'size_tolerance':num/den,'center_tolerance':cnum/cden})
    # Twice the center drift is an integer: |2*d|/2 <= cnum/cden*extent  <=>  |2*d|*cden <= 2*cnum*extent.
    dx2=2*bn[0]+bn[2]-2*br[0]-br[2]; dy2=2*bn[1]+bn[3]-2*br[1]-br[3]
    rep['pass_bbox_center']=abs(dx2)*cden <= 2*cnum*w and abs(dy2)*cden <= 2*cnum*h
    rep['pass_bbox_size']=abs(bn[2]-br[2])*den <= num*br[2] and abs(bn[3]-br[3])*den <= num*br[3]
    rep['pass']=rep['pass_bbox_center'] and rep['pass_bbox_size']
    overlay=np.zeros((*ref.shape,3), dtype=np.uint8)
    overlay[ref]=[0,255,255]
    overlay[ren]=[255,255,0]
    overlay[np.logical_and(ref,ren)]=[0,255,0]
    overlay[np.logical_xor(ref,ren)]=[255,0,0]
    return rep, overlay

def write_overlay(overlay, path):
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    if not cv2.imwrite(str(path), cv2.cvtColor(overlay, cv2.COLOR_RGB2BGR)): raise RuntimeError(f'cannot write {path}')

def compare(ref_path, ren_path, out_overlay, ref_mode='wire_black', ren_mode='bright', view=None):
    ref_rgb, ref=load_mask(Path(ref_path), ref_mode)
    ren_rgb, ren=load_mask(Path(ren_path), ren_mode)
    rep, overlay=measure(ref, ren, view)
    rep.update({'reference':str(ref_path),'render':str(ren_path),'reference_mode':ref_mode,'render_mode':ren_mode})
    if overlay is not None: write_overlay(overlay, out_overlay)
    return rep

def main():
    ap=argparse.ArgumentParser()
    for v in VIEWS:
        ap.add_argument(f'--{v}-template')
        ap.add_argument(f'--{v}-render')
    ap.add_argument('--out', required=True)
    ap.add_argument('--overlay-dir', required=True)
    ap.add_argument('--require-views', help='comma-separated views that must pass; default: every view given a template or a render')
    args=ap.parse_args()
    given=[v for v in VIEWS if getattr(args,f'{v}_template') or getattr(args,f'{v}_render')]
    required=[v.strip() for v in args.require_views.split(',') if v.strip()] if args.require_views else given
    unknown=[v for v in required if v not in VIEWS]
    if unknown: ap.error(f'unknown views: {unknown}')
    report={'schema':'multiview_fit_report.v2','views':{},'summary':{}}
    for v in dict.fromkeys(given+required):
        t=getattr(args,f'{v}_template'); r=getattr(args,f'{v}_render')
        if t and r: report['views'][v]=compare(t,r,Path(args.overlay_dir)/f'{v}_fit_overlay.png',view=v)
    s=report['summary']
    s['required_views']=required
    s['missing_views']=[v for v in required if v not in report['views']]
    s['failed_views']=[v for v in required if v in report['views'] and not report['views'][v]['pass']]
    # Required-set verdicts: an empty set, a missing view or a view with errors never passes.
    ok=lambda key: bool(required) and not s['missing_views'] and all(report['views'][v].get(key,False) for v in required)
    s['all_bbox_centers_pass']=ok('pass_bbox_center')
    s['all_bbox_sizes_pass']=ok('pass_bbox_size')
    s['all_views_pass_first_pass']=s['all_bbox_centers_pass'] and s['all_bbox_sizes_pass']
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    Path(args.out).write_text(json.dumps(report, indent=2), encoding='utf-8')
    print(json.dumps(s, indent=2))
if __name__=='__main__': main()
