/**
 * 地面轨迹视图模型：把 MotionSession 的纯帧数据整理成 Canvas 绘制所需的
 * 折线、包围盒、相机与时间轴条带。本模块不接触 DOM。
 */

                                                              
import { contactWindowsInRange,                } from './clip.js';
                                              

                         
               
               
               
               
 

                         
                
                 
                          
                
                      
                              
                              
                                            
 

export const GROUND_PADDING_M = 0.7;
export const GROUND_MIN_SPAN_M = 2.4;

/** 根据要绘制的所有点计算自适应包围盒与等比相机（y 轴不翻转，与 Canvas 约定一致）。 */
export function createCamera(bounds        , width        , height        )         {
  const spanX = Math.max(bounds.maxX - bounds.minX, GROUND_MIN_SPAN_M);
  const spanY = Math.max(bounds.maxY - bounds.minY, GROUND_MIN_SPAN_M);
  const cx = (bounds.minX + bounds.maxX) / 2;
  const cy = (bounds.minY + bounds.maxY) / 2;
  const padPx = 46;
  const scale = Math.min((width - padPx * 2) / spanX, (height - padPx * 2) / spanY);
  return {
    width,
    height,
    scale,
    toScreen: (p      )       => ({
      x: width / 2 + (p.x - cx) * scale,
      y: height / 2 + (p.y - cy) * scale,
    }),
    toWorld: (sx        , sy        )       => ({
      x: cx + (sx - width / 2) / scale,
      y: cy + (sy - height / 2) / scale,
    }),
  };
}

                              
                         
            
               
                  
                 
                 
              
 

function expandBounds(bounds        , p      )       {
  if (p.x < bounds.minX) bounds.minX = p.x;
  if (p.x > bounds.maxX) bounds.maxX = p.x;
  if (p.y < bounds.minY) bounds.minY = p.y;
  if (p.y > bounds.maxY) bounds.maxY = p.y;
}

/** 构建某播放时刻的地面视图模型；trajectoryPoints 控制折线采样密度。 */
export function buildGroundModel(
  session               ,
  t        ,
  canvasWidth        ,
  canvasHeight        ,
  trajectoryPoints = 360,
)              {
  const frames = session.sampleFrames(trajectoryPoints);
  const frame = session.frame(t);

  const bounds         = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  for (const f of frames) {
    for (const pose of [f.source, f.target, f.plain, f.locked]) {
      expandBounds(bounds, pose.root);
      expandBounds(bounds, pose.feet.L);
      expandBounds(bounds, pose.feet.R);
    }
  }
  for (const pin of session.pins) expandBounds(bounds, pin.point);
  expandBounds(bounds, frame.plain.root);
  expandBounds(bounds, frame.locked.root);
  expandBounds(bounds, frame.source.root);
  expandBounds(bounds, frame.target.root);
  if (!Number.isFinite(bounds.minX)) {
    bounds.minX = -1;
    bounds.minY = -1;
    bounds.maxX = 1;
    bounds.maxY = 1;
  }
  bounds.minX -= GROUND_PADDING_M;
  bounds.minY -= GROUND_PADDING_M;
  bounds.maxX += GROUND_PADDING_M;
  bounds.maxY += GROUND_PADDING_M;

  const camera = createCamera(bounds, canvasWidth, canvasHeight);
  return { session, t, frame, frames, bounds, camera, pins: session.pins };
}

                               
             
              
                
                          
              
                
                
 

export const TIMELINE_ROWS = [
  { key: 'source-L', label: '源 · 左脚', clip: 'source'         , foot: 'L'          , color: '#4d9fff' },
  { key: 'source-R', label: '源 · 右脚', clip: 'source'         , foot: 'R'          , color: '#7fb8ff' },
  { key: 'target-L', label: '目标 · 左脚', clip: 'target'         , foot: 'L'          , color: '#ffb454' },
  { key: 'target-R', label: '目标 · 右脚', clip: 'target'         , foot: 'R'          , color: '#ffd08a' },
]         ;

/**
 * 把两个片段的着地区间映射到会话时间轴，生成时间轴条带。
 * 源片段映射 uS(t)=φ+(t-ts)，目标 uT(t)=tp+(t-ts)。
 */
export function buildTimelineBands(session               )                 {
  const bands                 = [];
  const addClipBands = (model           , which                     ) => {
    const u0 = which === 'source' ? session.uSource(0) : session.uTarget(0);
    const u1 = which === 'source' ? session.uSource(session.span) : session.uTarget(session.span);
    const phase = which === 'source' ? session.cfg.sourcePhase : session.cfg.targetPhase;
    for (const row of TIMELINE_ROWS) {
      if (row.clip !== which) continue;
      const windows = contactWindowsInRange(model, row.foot, u0, u1);
      for (const w of windows) {
        const tStart = session.tSwitch + (w.start - phase);
        const tEnd = session.tSwitch + (w.end - phase);
        bands.push({
          id: `${row.key}-${w.start.toFixed(3)}`,
          row: TIMELINE_ROWS.indexOf(row),
          label: row.label,
          start: tStart,
          end: tEnd,
          color: row.color,
          foot: row.foot,
        });
      }
    }
  };
  addClipBands(session.cfg.source, 'source');
  addClipBands(session.cfg.target, 'target');
  return bands;
}

/** 漂亮的网格步长（米），让网格间距接近 70–130 像素。 */
export function niceGridStep(scale        )         {
  const target = 90 / scale;
  const candidates = [0.1, 0.25, 0.5, 1, 2, 5, 10, 20];
  for (const c of candidates) if (c >= target * 0.6) return c;
  return 20;
}
