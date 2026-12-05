/**
 * 切换会话：把源片段 → 目标片段的一次动作切换建模为纯函数时间线。
 *
 * 时间线（会话秒 t，[0, span]）：
 *   |<-- lead -->|<------ duration D ------>|<-- tail -->|
 *  0            tSwitch                    tSwitch+D     span
 *
 *  - 切换时刻 tSwitch = lead：源片段相位 = sourcePhase（周期内任意秒），
 *    目标片段相位 = targetPhase（默认 0）。
 *  - 源片段时间 uS(t) = sourcePhase + (t - tSwitch)
 *  - 目标片段时间 uT(t) = targetPhase + (t - tSwitch)
 *  - 混合权重 w(t) 为缓动曲线，切换前 0、切换后 1。
 *
 * 所有结果都由 frame(t) 纯计算得到：拖时间条与顺播只是以不同方式喂入同一个 t，
 * 因此同一时刻必然得到相同轨迹与诊断。
 */

import {
  blendWeight,
  distance,
  footWorld,
  lerp,
  lerpVec,
  radiansToDegrees,
  wrapDegrees,
                  
              
            
} from './math.js';
import {
  contactInstanceAt,
  flightPhases,
  headingSeamEvents,
  sampleClip,
                 
} from './clip.js';

                                 
                    
                    
                                            
                      
                           
                      
                 
                   
                          
               
                             
               
                    
                                             
                            
                                           
                               
 

                      
             
               
                                
              
                                           
                           
                   
                                        
                      
                    
                                  
                 
                 
                   
                               
 

                           
             
                                 
                  
                             
                     
                                  
                        
                             
 

                           
               
            
               
                   
 

                                   
                            
              
                      
                                               
                                              
                     
 

                        
            
            
                                         
             
             
                   
                   
                                   
                  
                                     
                   
              
                    
                                    
 

                                   
                
              
                   
                  
                         
 

                             
               
                  
                 
 

                                     
               
                   
                      
              
                                                
                       
                    
                        
                      
 

                              
               
              
                                                
                                               
                               
                        
                          
 

                                  
                   
             
             
                  
                
                        
 

                            
               
                  
                             
                                           
                                
                                  
                                                                       
                                                                       
                     
 

const FOOT_ORDER           = ['L', 'R'];
const ZERO       = { x: 0, y: 0 };

export function createScenarioConfig(
  source           ,
  target           ,
  overrides                                                     = {},
)                 {
  const cfg                 = {
    source,
    target,
    sourcePhase: 0,
    targetPhase: 0,
    duration: 0.8,
    lead: 0.5,
    tail: 1.0,
    curve: 'smoothstep',
    lockFoot: 'auto',
    conflictGapTolerance: 0.03,
    ...overrides,
  };
  validateConfig(cfg);
  return cfg;
}

export function validateConfig(cfg                )       {
  if (!(cfg.duration > 0)) throw new RangeError('过渡时长必须大于 0');
  if (!(cfg.lead >= 0 && cfg.tail >= 0)) throw new RangeError('前后保留时长不能为负');
  if (!(cfg.sourcePhase >= 0 && cfg.sourcePhase < cfg.source.T)) {
    throw new RangeError(`源切换相位必须在 [0, ${cfg.source.T}) 内，收到 ${cfg.sourcePhase}`);
  }
  if (!(cfg.targetPhase >= 0 && cfg.targetPhase < cfg.target.T)) {
    throw new RangeError(`目标相位必须在 [0, ${cfg.target.T}) 内，收到 ${cfg.targetPhase}`);
  }
  if (!(cfg.conflictGapTolerance >= 0)) throw new RangeError('冲突阈值不能为负');
}

export class MotionSession {
           cfg                ;
           tSwitch        ;
           span        ;
           pins       ;
           anchor            ;
           targetLandingPin            ;

  /** 目标无界朝向相对源朝向在切换点的最短分支整数圈对齐量。 */
                   alignTurns        ;
                   rootS0      ;
                   rootT0      ;
                   headS0        ;
                   headT0        ;

  constructor(cfg                ) {
    validateConfig(cfg);
    this.cfg = cfg;
    this.tSwitch = cfg.lead;
    this.span = cfg.lead + cfg.duration + cfg.tail;

    const srcAtSwitch = sampleClip(cfg.source, cfg.sourcePhase);
    const tgtAtSwitch = sampleClip(cfg.target, cfg.targetPhase);
    this.rootS0 = srcAtSwitch.root;
    this.rootT0 = tgtAtSwitch.root;
    this.headS0 = srcAtSwitch.heading;
    this.headT0 = tgtAtSwitch.heading;
    // 选择整数圈使切换瞬间两条朝向轨迹的差落在短方向 [-PI, PI]。
    this.alignTurns = Math.round((this.headS0 - this.headT0) / (Math.PI * 2));

    this.pins = this.buildPins();
    this.anchor = this.pins.find((p) => p.kind === 'source-anchor') ?? null;
    this.targetLandingPin = this.pins.find((p) => p.kind === 'target-landing') ?? null;
  }

  /** 会话时间 t 对应的源片段时间。 */
  uSource(t        )         {
    return this.cfg.sourcePhase + (t - this.tSwitch);
  }

  /** 会话时间 t 对应的目标片段时间。 */
  uTarget(t        )         {
    return this.cfg.targetPhase + (t - this.tSwitch);
  }

  weightAt(t        )         {
    return blendWeight((t - this.tSwitch) / this.cfg.duration, this.cfg.curve);
  }

          buildPins()        {
    const pins        = [];
    const { source, target, sourcePhase, targetPhase } = this.cfg;

    // 1) 切换前已踩住的源脚：切换相位处所有生效的源接触实例。
    const anchorFeet           = this.cfg.lockFoot !== 'auto' ? [this.cfg.lockFoot] : FOOT_ORDER.filter((f) =>
      contactInstanceAt(source, f, sourcePhase),
    );

    anchorFeet.forEach((foot, idx) => {
      const inst = contactInstanceAt(source, foot, sourcePhase);
      const poseAtPhi = sampleClip(source, sourcePhase);
      const footClip = footWorld(poseAtPhi.root, poseAtPhi.heading, poseAtPhi.footLocal[foot]);
      const point = { x: footClip.x - this.rootS0.x, y: footClip.y - this.rootS0.y };
      const lo = inst ? inst.lo : sourcePhase;
      const hi = inst ? inst.hi : sourcePhase;
      pins.push({
        id: `anchor-${foot}`,
        foot,
        point,
        kind: 'source-anchor',
        priority: idx,
        windowStart: this.tSwitch + (lo - sourcePhase),
        windowEnd: this.tSwitch + (hi - sourcePhase),
        clipLo: lo,
        clipHi: hi,
        clipName: source.name,
        crossesLoopBoundary: inst
          ? inst.interval.crossesBoundary || hi > source.T + 1e-9 || lo < -1e-9
          : false,
      });
    });

    // 2) 目标脚落下：取切换后时间窗内最早的目标接触开始事件。
    let best                                                      = null;
    for (const f of FOOT_ORDER) {
      for (const c of target.contacts) {
        if (c.foot !== f) continue;
        const tLand = this.tSwitch + (c.start - targetPhase);
        if (tLand < this.tSwitch - 1e-9) continue; // 落点在切换之前
        if (tLand > this.span + 1e-9) continue;
        if (!best || c.start < best.start) best = { foot: f, start: c.start, end: c.end };
      }
    }
    if (best) {
      const landingPose = sampleClip(target, best.start);
      const footClip = footWorld(landingPose.root, landingPose.heading, landingPose.footLocal[best.foot]);
      const point = { x: footClip.x - this.rootT0.x, y: footClip.y - this.rootT0.y };
      pins.push({
        id: `target-landing-${best.foot}`,
        foot: best.foot,
        point,
        kind: 'target-landing',
        priority: 10,
        windowStart: this.tSwitch + (best.start - targetPhase),
        windowEnd: this.tSwitch + (best.end - targetPhase),
        clipLo: best.start,
        clipHi: best.end,
        clipName: target.name,
        crossesLoopBoundary: best.end > target.T + 1e-9,
      });
    }

    // 优先级排序：源锚点在前（L 先于 R），目标落点在后。
    pins.sort(
      (a, b) => a.priority - b.priority || FOOT_ORDER.indexOf(a.foot) - FOOT_ORDER.indexOf(b.foot),
    );
    return pins;
  }

  /** 计算原始片段在会话坐标系下的姿态（根在切换点平移到原点）。 */
          rawPose(model           , u        , root0      , headingShiftTurns        )           {
    const pose = sampleClip(model, u);
    const root = { x: pose.root.x - root0.x, y: pose.root.y - root0.y };
    const heading = pose.heading + headingShiftTurns * Math.PI * 2;
    const feet = {
      L: footWorld(root, heading, pose.footLocal.L),
      R: footWorld(root, heading, pose.footLocal.R),
    }                        ;
    return {
      root,
      heading,
      headingDeg: wrapDegrees(radiansToDegrees(heading)),
      footLocal: { ...pose.footLocal },
      feet,
    };
  }

  /** 纯函数：求会话时刻 t 的完整帧。 */
  frame(t        )        {
    if (!Number.isFinite(t)) throw new RangeError('会话时间必须是有限数');
    const w = this.weightAt(t);
    const region                  =
      t < this.tSwitch ? 'lead' : t > this.tSwitch + this.cfg.duration ? 'tail' : 'transition';
    const uS = this.uSource(t);
    const uT = this.uTarget(t);

    // 原始轨迹（目标朝向加最短分支整圈对齐；整圈不影响旋转与脚世界位置）。
    const source = this.rawPose(this.cfg.source, uS, this.rootS0, 0);
    const targetPose = sampleClip(this.cfg.target, uT);
    const target = this.rawPose(this.cfg.target, uT, this.rootT0, this.alignTurns);
    const targetHeadingAligned = targetPose.heading + this.alignTurns * Math.PI * 2;

    // 普通混合：根位移插值、朝向在对齐无界空间插值、根局部脚偏移插值，
    // 再用混合后的根与朝向重建世界脚 —— 与引擎里常见的局部姿态交叉淡化一致。
    const plainRoot = lerpVec(source.root, target.root, w);
    const plainHeading = lerp(source.heading, targetHeadingAligned, w);
    const plainLocal = {
      L: lerpVec(source.footLocal.L, targetPose.footLocal.L, w),
      R: lerpVec(source.footLocal.R, targetPose.footLocal.R, w),
    }                        ;
    const plainFeet = {
      L: footWorld(plainRoot, plainHeading, plainLocal.L),
      R: footWorld(plainRoot, plainHeading, plainLocal.R),
    }                        ;
    const plain           = {
      root: plainRoot,
      heading: plainHeading,
      headingDeg: wrapDegrees(radiansToDegrees(plainHeading)),
      footLocal: plainLocal,
      feet: plainFeet,
    };

    // 当前生效的着地约束（时间窗闭区间，带小容差）。
    const eps = 1e-7;
    const activePins = this.pins.filter(
      (p) => t >= p.windowStart - eps && t <= p.windowEnd + eps,
    );

    // 保留支撑脚求解：
    // 以最高优先级约束为主锚，用混合后的局部脚偏移反推根位置 R* = P - Rot(h)*local，
    // 使主锚脚精确落在固定着地点；其余脚随 R* 与混合局部偏移自然移动。
    let lockedRoot = plainRoot;
    const lockedHeading = plainHeading;
    const lockedLocal = plainLocal;
    let conflict                          = null;

    if (activePins.length > 0) {
      const primary = activePins[0]; // pins 已按优先级排序
      const rotatedPrimary = footWorld(ZERO, lockedHeading, lockedLocal[primary.foot]);
      lockedRoot = { x: primary.point.x - rotatedPrimary.x, y: primary.point.y - rotatedPrimary.y };

      const impliedRoots                                = { [primary.foot]: { ...lockedRoot } };
      const errors             = [];
      let maxGap = 0;

      for (const pin of activePins) {
        const rotated = footWorld(ZERO, lockedHeading, lockedLocal[pin.foot]);
        const implied = { x: pin.point.x - rotated.x, y: pin.point.y - rotated.y };
        impliedRoots[pin.foot] = implied;
        const actual = footWorld(lockedRoot, lockedHeading, lockedLocal[pin.foot]);
        const residual = distance(actual, pin.point);
        errors.push({ foot: pin.foot, pin: pin.point, actual, residual });
        if (pin !== primary) maxGap = Math.max(maxGap, distance(implied, lockedRoot));
      }

      if (activePins.length >= 2 && maxGap > this.cfg.conflictGapTolerance) {
        conflict = { gap: maxGap, primaryFoot: primary.foot, impliedRoots, errors };
      }
    }

    const lockedFeet = {
      L: footWorld(lockedRoot, lockedHeading, lockedLocal.L),
      R: footWorld(lockedRoot, lockedHeading, lockedLocal.R),
    }                        ;
    const locked           = {
      root: lockedRoot,
      heading: lockedHeading,
      headingDeg: wrapDegrees(radiansToDegrees(lockedHeading)),
      footLocal: lockedLocal,
      feet: lockedFeet,
    };

    return {
      t,
      w,
      region,
      uS,
      uT,
      source,
      target,
      plain,
      locked,
      pins: this.pins,
      activePins,
      conflict,
    };
  }

  /** 密采样整条时间线，用于地面轨迹。 */
  sampleFrames(count = 320)          {
    const frames          = [];
    for (let i = 0; i <= count; i += 1) {
      frames.push(this.frame((this.span * i) / count));
    }
    return frames;
  }

  /** 完整诊断：冲突区间、滑动量、落点核对、接缝、腾空段。 */
  diagnose(gridSteps = 1600)            {
    const warnings = [...this.cfg.source.clip.warnings, ...this.cfg.target.clip.warnings];

    // ---- 冲突区间扫描 + 峰值细化 ----
    const gridDt = this.span / gridSteps;
    const rawHits                                                            = [];
    for (let i = 0; i <= gridSteps; i += 1) {
      const t = gridDt * i;
      const f = this.frame(t);
      if (f.conflict) {
        const other = f.activePins.find((p) => p !== f.activePins[0]);
        rawHits.push({
          t,
          gap: f.conflict.gap,
          feet: [f.conflict.primaryFoot, other ? other.foot : f.conflict.primaryFoot],
        });
      }
    }
    const conflicts                     = [];
    if (rawHits.length > 0) {
      let runStart = rawHits[0].t;
      let runPrev = rawHits[0].t;
      let peak = rawHits[0];
      const flush = (end        ) => {
        let bestT = peak.t;
        let bestGap = peak.gap;
        const fine = 400;
        for (let i = 0; i <= fine; i += 1) {
          const t = runStart + ((end - runStart) * i) / fine;
          const f = this.frame(t);
          if (f.conflict && f.conflict.gap > bestGap) {
            bestGap = f.conflict.gap;
            bestT = t;
          }
        }
        conflicts.push({ start: runStart, end, peakTime: bestT, peakGap: bestGap, feet: peak.feet });
      };
      for (let i = 1; i < rawHits.length; i += 1) {
        const hit = rawHits[i];
        if (hit.t - runPrev <= gridDt * 1.5 + 1e-9) {
          runPrev = hit.t;
          if (hit.gap > peak.gap) peak = hit;
        } else {
          flush(runPrev);
          runStart = hit.t;
          runPrev = hit.t;
          peak = hit;
        }
      }
      flush(runPrev);
    }

    // ---- 锚点滑动量 ----
    let anchorCheck                     = null;
    if (this.anchor) {
      const a = this.anchor;
      const scanWindow = (w0        , w1        , mode                    , foot        )             => {
        let maxSlip = -1;
        let atTime = w0;
        const steps = 600;
        for (let i = 0; i <= steps; i += 1) {
          const t = w0 + ((w1 - w0) * i) / steps;
          const f = this.frame(t);
          const pose = mode === 'plain' ? f.plain : f.locked;
          const slip = distance(pose.feet[foot], a.point);
          if (slip > maxSlip) {
            maxSlip = slip;
            atTime = t;
          }
        }
        return { foot, maxSlip, atTime };
      };
      anchorCheck = {
        foot: a.foot,
        point: a.point,
        sessionWindow: { start: a.windowStart, end: a.windowEnd },
        sourceClipWindow: { lo: a.clipLo, hi: a.clipHi },
        crossesLoopBoundary: a.crossesLoopBoundary,
        plainSlip: scanWindow(a.windowStart, a.windowEnd, 'plain', a.foot),
        lockedError: scanWindow(a.windowStart, a.windowEnd, 'locked', a.foot),
      };
    }

    // ---- 目标落点核对 ----
    let targetLanding                            = null;
    if (this.targetLandingPin) {
      const p = this.targetLandingPin;
      const tLand = p.windowStart;
      const f = this.frame(tLand);
      const plainAt = f.plain.feet[p.foot];
      const lockedAt = f.locked.feet[p.foot];
      targetLanding = {
        foot: p.foot,
        clipTime: p.clipLo,
        sessionTime: tLand,
        point: p.point,
        contactWindow: { start: p.windowStart, end: p.windowEnd },
        plainAtLanding: plainAt,
        plainSlip: distance(plainAt, p.point),
        lockedAtLanding: lockedAt,
        lockedError: distance(lockedAt, p.point),
      };
    }

    return {
      span: this.span,
      tSwitch: this.tSwitch,
      anchor: anchorCheck,
      targetLanding,
      conflicts,
      headingSeams: [
        ...headingSeamEvents(this.cfg.source).map((e) => ({ clipName: this.cfg.source.name, ...e })),
        ...headingSeamEvents(this.cfg.target).map((e) => ({ clipName: this.cfg.target.name, ...e })),
      ],
      sourceFlights: flightPhases(this.cfg.source),
      targetFlights: flightPhases(this.cfg.target),
      warnings,
    };
  }
}
