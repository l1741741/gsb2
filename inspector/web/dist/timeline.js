                                                                         

/** 速度推进段（不含停拍）：谱面格区间 [tickStart, tickEnd] 内按恒定 ms/格 推进。 */
                            
               
                    
                  
                          
                 
                          
               
                    
              
 

/** 停拍平台段：播放器时间从 tStart 走到 tEnd，谱面位置锁定在 tick。 */
                            
               
               
                     
                 
               
 

                                                  

                           
               
                     
                                         
                      
                        
                     
                 
 

                               
                                     
               
                                   
                  
                               
                           
                  
 

                               
                                                       
               
                    
                     
                                            
               
                          
                   
                            
                
 

                           
                             
                           
                              
                                   
                                 
                                                                                 
     
                       
                               
                           
     
                                                
                                        
                                                        
                                                      
                                      
                                                                       
 

export function msPerTickForBpm(bpm        , divisions        )         {
  // 一拍 = 60000/bpm 毫秒；一拍 divisions 格。
  return 60_000 / (bpm * divisions);
}

/**
 * 由归一化谱面构建唯一的时间地图。
 * 同一套换算同时供给：音符定位（Canvas）、规则检查（实际时间差）、预览走带（正反查表）。
 */
export function createTimeline(chart                 )           {
  const { divisions, initialBpm, tempoChanges, stops, endTick } = chart;

  const tempoMarkers                                       = [
    { tick: 0, bpm: initialBpm },
    ...tempoChanges.map((change) => ({ tick: change.tick, bpm: change.bpm })),
  ].sort((a, b) => a.tick - b.tick);

  const stopByTick = new Map                  (stops.map((stop) => [stop.tick, stop]));

  const eventTicks = new Set        ([0, endTick, ...tempoChanges.map((c) => c.tick), ...stops.map((s) => s.tick)]);
  const events = [...eventTicks].sort((a, b) => a - b);

  const tempoAtTick = (tick        )                                => {
    let current = tempoMarkers[0] ?? { tick: 0, bpm: initialBpm };
    for (const marker of tempoMarkers) {
      if (marker.tick <= tick) current = marker;
      else break;
    }
    return current;
  };

  const phases                  = [];
  const stopBands             = [];
  let playerTime = 0;

  for (let i = 0; i < events.length; i += 1) {
    const eventTick = events[i]          ;
    const arrivalTime = playerTime; // 到达该拍点的时刻 = 该 tick 音符的触发时刻

    const stop = stopByTick.get(eventTick);
    if (stop) {
      const band           = {
        tick: eventTick,
        durationMs: stop.durationMs,
        entryTimeMs: arrivalTime,
        exitTimeMs: arrivalTime + stop.durationMs,
        mark: stop,
      };
      stopBands.push(band);
      phases.push({
        kind: 'stop',
        tick: eventTick,
        durationMs: stop.durationMs,
        tStart: arrivalTime,
        tEnd: band.exitTimeMs,
      });
      playerTime = band.exitTimeMs;
    }

    const nextTick = events[i + 1];
    if (nextTick !== undefined && nextTick > eventTick) {
      const tempo = tempoAtTick(eventTick);
      const msPerTick = msPerTickForBpm(tempo.bpm, divisions);
      const duration = (nextTick - eventTick) * msPerTick;
      const phase            = {
        kind: 'prog',
        tickStart: eventTick,
        tickEnd: nextTick,
        tStart: playerTime,
        tEnd: playerTime + duration,
        msPerTick,
        bpm: tempo.bpm,
      };
      phases.push(phase);
      playerTime = phase.tEnd;
    }
  }

  const durationMs = playerTime;

  const clampTick = (tick        )         => Math.min(endTick, Math.max(0, tick));
  const clampTime = (time        )         => Math.min(durationMs, Math.max(0, time));

  const timeAtTick = (rawTick        )         => {
    const tick = clampTick(rawTick);
    // 优先在速度段内插值；停拍锚点格会落在前一段的 tEnd（= 入口时刻）。
    for (const phase of phases) {
      if (phase.kind !== 'prog') continue;
      if (tick >= phase.tickStart && tick <= phase.tickEnd) {
        return phase.tStart + (tick - phase.tickStart) * phase.msPerTick;
      }
    }
    // 理论上不会到达：tick 0 且只有停拍等退化情况。
    return 0;
  };

  const tickAtTime = (rawTimeMs        )               => {
    const time = clampTime(rawTimeMs);
    for (const phase of phases) {
      if (phase.kind === 'stop') {
        // [tStart, tEnd) 为停拍平台；tEnd 精确等于出口，交回速度段。
        if (time >= phase.tStart && time < phase.tEnd) {
          const band = stopBands.find((b) => b.tick === phase.tick);
          return {
            tick: phase.tick,
            inStop: true,
            stopRemainingMs: phase.tEnd - time,
            ...(band ? { stop: band } : {}),
          };
        }
        continue;
      }
      if (time >= phase.tStart && time <= phase.tEnd) {
        const tick = phase.tickStart + (time - phase.tStart) / phase.msPerTick;
        return { tick: clampTick(tick), inStop: false };
      }
    }
    // 末时刻：落在最后一个事件格。
    return { tick: endTick, inStop: false };
  };

  const beatAtTick = (rawTick        )               => {
    const tick = clampTick(rawTick);
    const beat = tick / divisions;
    const beatNumber = Math.floor(beat) + 1;
    const cell = Math.min(divisions - 1, Math.max(0, Math.floor(tick - Math.floor(tick / divisions) * divisions)));
    const beatText = beat.toFixed(2);
    return {
      beat,
      beatNumber,
      cell,
      beatText,
      label: `第 ${beatNumber} 拍 · 格 ${cell}/${divisions}（拍坐标 ${beatText}）`,
    };
  };

  const progressionSpanMs = (tickA        , tickB        )         => {
    const a = clampTick(Math.min(tickA, tickB));
    const b = clampTick(Math.max(tickA, tickB));
    let span = 0;
    for (const phase of phases) {
      if (phase.kind !== 'prog') continue;
      const lo = Math.max(a, phase.tickStart);
      const hi = Math.min(b, phase.tickEnd);
      if (hi > lo) span += (hi - lo) * phase.msPerTick;
    }
    return span;
  };

  return {
    divisions,
    endTick,
    durationMs,
    phases,
    stopBands,
    tempoAtTick,
    timeAtTick,
    tickAtTime,
    beatAtTick,
    progressionSpanMs,
  };
}

/** 毫秒格式化为 `1234 ms`（保留至多 3 位小数，去掉多余 0）。 */
export function formatMs(ms        )         {
  const rounded = Math.round(ms * 1000) / 1000;
  return `${Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(3).replace(/0+$/, '').replace(/\.$/, '')} ms`;
}

/** 毫秒格式化为播放器时钟 `mm:ss.mmm`。 */
export function formatClock(ms        )         {
  const clamped = Math.max(0, ms);
  const totalSeconds = clamped / 1000;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = Math.floor(totalSeconds % 60);
  const millis = Math.floor(clamped % 1000);
  const pad = (value        , width = 2)         => String(value).padStart(width, '0');
  return `${pad(minutes)}:${pad(seconds)}.${pad(millis, 3)}`;
}
