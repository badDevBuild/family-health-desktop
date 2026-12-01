import { createHash } from 'node:crypto';
import { readFile,writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createCanvas,loadImage } from '@napi-rs/canvas';
import type { DirectOriginalImageMapping } from '@ingestion';

type Band = NonNullable<DirectOriginalImageMapping['rowBand']>;
type Box = { left: number; right: number; top: number; bottom: number };
const checksum = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** 在表头唯一成框、后续行开头有连续正文且与页尾明显分离时才裁图。仅定位图形，列字仍由模型核。 */
export function locateScanTableContinuation(data: Uint8ClampedArray, width: number, height: number,
  leading: Pick<Band,'top'|'bottom'>, pending: Pick<Band,'top'|'bottom'>): [Box,Box] | undefined {
  if (data.length !== width*height*4 || leading.top < 0 || leading.bottom !== pending.top
    || pending.bottom > height || leading.top >= leading.bottom || pending.top >= pending.bottom) return;
  const ink = (x: number, y: number, ceiling: number) => {
    const offset = (y*width+x)*4;
    return Math.max(data[offset]!,data[offset+1]!,data[offset+2]!) < ceiling;
  };
  const rules: Box[] = [];
  for (let y=leading.top; y<leading.bottom; y++) {
    let run=0, start=0, longest=0, left=0, right=0;
    for (let x=0; x<width; x++) {
      if (!ink(x,y,183)) { run=0; continue; }
      if (run===0) start=x;
      if (++run>longest) { longest=run; left=start; right=x+1; }
    }
    if (longest<width*0.6) continue;
    const previous=rules.at(-1);
    if (previous?.bottom===y) {
      previous.bottom=y+1;
      previous.left=Math.min(previous.left,left);
      previous.right=Math.max(previous.right,right);
    } else rules.push({left,right,top:y,bottom:y+1});
  }
  const heads = rules.slice(0,-1).flatMap((first,i) => {
    const second = rules[i+1]!;
    const gap = second.top-first.bottom;
    if (gap < Math.max(8,height*0.006) || gap > height*0.035
      || Math.abs(first.left-second.left)>width*0.012 || Math.abs(first.right-second.right)>width*0.012) return [];
    return [{ left:Math.min(first.left,second.left),right:Math.max(first.right,second.right),top:first.top,bottom:second.bottom }];
  });
  if (heads.length!==1) return;
  const [header]=heads as [Box];
  // 表头横跨多栏，排除两条线之间的空白和单列正文。
  const occupied = Array.from({length:6},(_,index)=>{
    const firstX = Math.floor(header.left+(header.right-header.left)*index/6);
    const endX = Math.floor(header.left+(header.right-header.left)*(index+1)/6);
    let seen=0;
    for (let y=header.top+3; y<header.bottom-3; y++) for (let x=firstX; x<endX; x++) {
      if (ink(x,y,200)) seen++;
    }
    return seen > 4;
  });
  if (occupied.filter(Boolean).length<5) return;
  const lines: number[]=[];
  for (let y=pending.top; y<pending.bottom; y++) {
    let n=0;
    for (let x=header.left; x<header.right; x++) if (ink(x,y,200)) n++;
    if (n>=Math.max(8,width*0.005)) lines.push(y);
  }
  const first=lines[0];
  const separator=lines.findIndex((y,i)=>i>0 && y-lines[i-1]!>height*0.035);
  if (first===undefined || first-pending.top>height*0.03 || separator<2) return;
  const end=lines[separator-1]!;
  if (end-first<height*0.06 || end-first>height*0.65) return;
  const padding=Math.max(3,Math.floor(height*0.003));
  const padded=(box: Box,min: number,max: number): Box => ({left:Math.max(0,box.left-padding),
    right:Math.min(width,box.right+padding),top:Math.max(min,box.top-padding),bottom:Math.min(max,box.bottom+padding)});
  return [padded(header,leading.top,leading.bottom),
    padded({left:header.left,right:header.right,top:first,bottom:end+1},pending.top,pending.bottom)];
}

export async function scanTableProofImages(image: DirectOriginalImageMapping, leading: Band, pending: Band, directory: string) {
  if (image.rowBand || [leading,pending].some(band=>band.header || band.pageImageSha256!==image.sha256
    || band.pageImageHeight!==image.height)) return;
  const bytes=await readFile(image.path);
  if (checksum(bytes)!==image.sha256) return;
  const source=await loadImage(bytes);
  if (source.width!==image.width || source.height!==image.height) return;
  const full=createCanvas(image.width,image.height);
  const fullCTX=full.getContext('2d');
  fullCTX.drawImage(source,0,0);
  const rectangles=locateScanTableContinuation(fullCTX.getImageData(0,0,image.width,image.height).data,image.width,image.height,leading,pending);
  if (!rectangles) return;
  return Promise.all(rectangles.map(async (box,imageIndex)=>{
    const width=box.right-box.left;
    const height=box.bottom-box.top;
    const canvas=createCanvas(width,height);
    canvas.getContext('2d').drawImage(source,box.left,box.top,width,height,0,0,width,height);
    const png=canvas.toBuffer('image/png');
    const sha256=checksum(png);
    const path=join(directory,`scan-table-proof-${sha256}.png`);
    await writeFile(path,png,{mode:0o600});
    return { image:{...image,width,height,sha256,path,mediaType:'image/png' as const},
      proof:{...box,imageIndex,originalWidth:image.width,originalHeight:image.height,
        originalImageSha256:image.sha256,sourceImageSha256:sha256,method:'scan_table_v1' as const,
        role:imageIndex===0 ? 'header' : 'pending_rows',pageSourceSpanId:image.sourceSpanId} };
  }));
}
