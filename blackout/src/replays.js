// 三张原创关卡的内置通关回放。动作序列由引擎实际运行验证（均以 won 结束），
// 用 replayGame(level, actions) 即可重放。只存动作，关卡定义仍来自 levels.js。

export const BUILTIN_REPLAYS = {
  // 关卡 1「首次送电」：2 回合，把检查点接入发电机固定网。
  'first-light': [
    { type: 'rewire', squad: 'bravo', edge: '5,2|5,3' },
    { type: 'rewire', squad: 'bravo', edge: '5,1|5,2' },
  ],

  // 关卡 2「限时断电」：15 回合，先卸载照明，再沿左列启泵排水，最后把电送到检查点。
  'load-shedding': [
    { type: 'move', squad: 'alpha', x: 0, y: 0 },
    { type: 'rewire', squad: 'alpha', edge: '0,0|1,0' },
    { type: 'move', squad: 'alpha', x: 0, y: 1 },
    { type: 'rewire', squad: 'alpha', edge: '0,0|0,1' },
    { type: 'move', squad: 'alpha', x: 0, y: 2 },
    { type: 'rewire', squad: 'alpha', edge: '0,1|0,2' },
    { type: 'move', squad: 'alpha', x: 0, y: 3 },
    { type: 'rewire', squad: 'alpha', edge: '0,2|0,3' },
    { type: 'rewire', squad: 'alpha', edge: '0,3|1,3' },
    { type: 'move', squad: 'alpha', x: 1, y: 3 },
    { type: 'rewire', squad: 'alpha', edge: '1,3|2,3' },
    { type: 'move', squad: 'alpha', x: 2, y: 3 },
    { type: 'rewire', squad: 'alpha', edge: '2,3|3,3' },
    { type: 'move', squad: 'alpha', x: 3, y: 3 },
    { type: 'rewire', squad: 'alpha', edge: '3,3|4,3' },
  ],

  // 关卡 3「双队协同」：30 回合，alpha 卸载加热器并铺上方干线，
  // bravo 接通下方水泵与检查点，启泵后泵→中继→检查点依赖链同回合连锁获胜。
  'two-teams': [
    { type: 'move', squad: 'alpha', x: 2, y: 0 },
    { type: 'rewire', squad: 'alpha', edge: '2,0|2,1' },
    { type: 'rewire', squad: 'alpha', edge: '2,0|3,0' },
    { type: 'move', squad: 'alpha', x: 3, y: 0 },
    { type: 'rewire', squad: 'alpha', edge: '3,0|4,0' },
    { type: 'move', squad: 'alpha', x: 4, y: 0 },
    { type: 'rewire', squad: 'alpha', edge: '4,0|4,1' },
    { type: 'move', squad: 'alpha', x: 4, y: 1 },
    { type: 'rewire', squad: 'alpha', edge: '4,1|5,1' },
    { type: 'move', squad: 'alpha', x: 5, y: 1 },
    { type: 'rewire', squad: 'alpha', edge: '5,1|6,1' },
    { type: 'rewire', squad: 'bravo', edge: '1,6|2,6' },
    { type: 'move', squad: 'bravo', x: 2, y: 6 },
    { type: 'rewire', squad: 'bravo', edge: '2,6|3,6' },
    { type: 'move', squad: 'bravo', x: 3, y: 6 },
    { type: 'rewire', squad: 'bravo', edge: '3,6|4,6' },
    { type: 'move', squad: 'bravo', x: 4, y: 6 },
    { type: 'rewire', squad: 'bravo', edge: '4,5|4,6' },
    { type: 'move', squad: 'bravo', x: 4, y: 5 },
    { type: 'rewire', squad: 'bravo', edge: '4,4|4,5' },
    { type: 'move', squad: 'bravo', x: 4, y: 4 },
    { type: 'move', squad: 'bravo', x: 4, y: 5 },
    { type: 'move', squad: 'bravo', x: 4, y: 6 },
    { type: 'rewire', squad: 'bravo', edge: '4,6|5,6' },
    { type: 'move', squad: 'bravo', x: 5, y: 6 },
    { type: 'rewire', squad: 'bravo', edge: '5,6|6,6' },
    { type: 'move', squad: 'bravo', x: 4, y: 6 },
    { type: 'move', squad: 'bravo', x: 4, y: 5 },
    { type: 'move', squad: 'bravo', x: 4, y: 4 },
    { type: 'rewire', squad: 'bravo', edge: '3,4|4,4' },
  ],
};
