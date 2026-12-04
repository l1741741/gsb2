/**
 * 谱面 JSON 的数据契约（编辑器导出 → 本工具载入）。
 *
 * 时间坐标约定（全工具唯一的谱面坐标）：
 * - 一拍被切成 `divisions` 个整数格，所有拍点 / 音符位置都用整数 `tick` 表示，
 *   即 `tick = 拍数 × divisions + 拍内格`。例如 divisions=8 时，tick=48 表示第 7 拍
 *   （0-based 拍坐标 6.0）的第 0 格。
 * - 速度变化 `tempoChanges` 锚定在整数格 tick；该 tick 是新旧速度段的边界，
 *   新速度从该 tick 之后的格子开始生效（半开区间 [tick, nextTick)）。
 * - 停拍 `stops` 锚定在某个拍点 tick，`durationMs` 是播放器时间里的停顿时长。
 *   本工具固定采用「停拍入口侧」约定：锚点 tick 上的音符在停拍开始的瞬间判定
 *   （`timeAtTick(tick)` 即停拍入口时刻）；随后播放器时间继续走 durationMs，
 *   谱面位置锁定在该 tick；停拍结束后谱面从同一 tick 继续。
 * - 同一拍点同时存在速度变化与停拍时：先在入口侧触发该拍点音符，再进入停拍，
 *   停拍结束后按新速度推进。UI 与报告都会展示这一侧别。
 */

export const CHART_FORMAT = 'gsb-chart-inspector';
export const CHART_VERSION = 1;

/** 停拍触发侧约定。当前工具只实现 entry（入口侧 / 停拍之前）。 */
                                      

                             
                                 
             
                       
               
                           
                 
 

                            
                                                
               
              
                 
 

                              
                                          
               
                          
              
 

                           
                    
               
                             
                     
                              
                                
 

                                      

                            
                                  
             
                  
                 
                      
               
                                                    
                   
 

                                
                                                       
                         
 

                            
                  
                   
                 
                     
                    
                         
                     
                                          
                           
                    
                               
                  
                     
                       
                     
                           
 

/** 校验并归一化后的谱面（数组均已排序、beatPoints 已补全）。 */
                                                    
                              
                                
                
                          
                              
                    
                       
                     
                                    
                                  
                  
 
