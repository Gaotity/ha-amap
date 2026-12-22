# 轨迹算法与渲染

本页介绍 `ha-amap` 如何完全在浏览器本地完成坐标转换、四阶段停驻–移动分割、
运动学平滑、多模式道路拟合与 60fps Retina Canvas2D 渲染。

## 1. 本地零配额坐标转换

`src/geo/coord-transform.ts` 在本地完成 `wgs84`、`gcj02`、`bd09` 三种坐标系转换，不发起任何高德 API 请求：

- **中国大陆边界判断**：`outOfChina()` 使用矩形 `[72.004, 137.8347]` × `[0.8293, 55.8271]`。
  边界外坐标直接原样返回，避免误偏。
- **WGS-84 与 GCJ-02 互转**：基于 Krasovsky 椭球参数（$a = 6378245.0$，$e^2 = 0.006693421622965943$）进行正向偏移；
  反向函数 `gcj02ToWgs84()` 执行最多 `6` 次不动点迭代，在误差低于 `1e-9` 度时收敛（亚米级逆算精度）。
- **BD-09 与 GCJ-02 互转**：使用标准 `X_PI = π × 3000 / 180` 极坐标偏移公式完成互转。

## 2. 四阶段停驻–移动与路网可观测性管线

原始定位历史通常混杂室内 Wi-Fi 漂移、基站跳点与短时往返毛刺。
`src/data/history.ts` 与 `src/amap/road-snap-service.ts` 组成四阶段管线，避免把静止漂移画成虚假轨迹。

### 阶段 1：异方差方差建模与卡方异常值滤波（`cleanTrackPoints`）

为每个采样点建立异方差位置方差，将上报 GPS 精度与建筑尺度固有误差（$\sigma_0 = 15\text{ m}$）叠加：

$$
\sigma_i = \operatorname{clamp}(a_i,\ 8,\ 500), \qquad v_i = \sigma_i^2 + \sigma_0^2 = \sigma_i^2 + 225
$$

缺省精度时 $a_i$ 取 `18 m`。对于相邻三点 $(\text{prev}, \text{cur}, \text{next})$，
令跨距方差和 $v_{\text{sum}} = v_{\text{prev}} + v_{\text{next}}$，二维 95% 卡方阈值为 $\chi^2_{2,0.95} = 5.991$：

$$
\text{sameSpot} \iff \frac{d_{\text{span}}^2}{v_{\text{prev}} + v_{\text{next}}} \le 5.991 \ \lor\ \text{sameDwell}(\text{prev}, \text{next})
$$

其中 `sameDwell` 判定两点距离 $\le 45\text{ m}$，或位于同一区域且距离 $\le 300\text{ m}$。滤波器按顺序剔除三类毛刺（同时始终保留首尾端点）：

- **粗糙定位点（coarse）**：`gps_accuracy > 160 m` 且相邻点精度 $\le 100\text{ m}$、`dSpan < 0.8 * minJump`；
  或满足 `sameSpot` 且当前点精度 $\ge 55\text{ m}$、`minJump > 45 m`、`dSpan < 0.35 * minJump`。
- **单点 V 型尖刺（vSpike）**：前后间隔 $\le 10\text{ min}$，两侧跳变均 $> 350\text{ m}$，
  且 `dSpan < min(120 m, 0.25 * minJump)`。
- **乒乓回弹（pingPong）**：前后间隔 $\le 10\text{ min}$，满足 `sameSpot`，
  `minJump > max(55 m, sqrt(5.991 * vSum))` 且 `dSpan < min(45 m, 0.25 * minJump)`。

### 阶段 2：在线精度加权停驻质心与协同离场（`splitTrackIntoLegs`）

算法顺序扫描清洗后的轨迹点，维护在线精度加权质心（权重 $w_k = 1 / v_k$）：

$$
W = \sum_{k} w_k, \qquad \mu = \frac{1}{W}\sum_{k} w_k \mathbf{x}_k
$$

候选点与当前质心距离满足下式（或同一区域内距离 $\le 300\text{ m}$）时并入停驻簇：

$$
\|\mathbf{x} - \mu\|_2 \le \max\!\left(45,\ \sqrt{5.991\left(v + \frac{1}{W}\right)}\right)
$$

若下一采样点短暂越界，算法会在 `5` 分钟（`DWELL_CLUSTER_MS`）窗口内向前预看 1 个点；
如果再下一点落回停驻簇，则判定为单点噪声而不切断停驻。
当停驻跨度 $\ge 5\text{ min}$（或抵达末尾且位于同一区域）时确认停驻。

`pickSettledDwellPoint()` 从精度 $\le 65\text{ m}$ 的内部点中挑选几何中心稳态锚点
（代价函数 `1.5 * sigma + (k === start ? 35 : 0) + sum(dist)`）。
若离场或到达点与稳态点相距 $\ge 18\text{ m}$，则按 `4.5 m/s`（下限 `15 s`）补全过渡时间戳。
此外，遇到 $\ge 10\text{ min}$ 断档且区域切换或均速 $< 1500\text{ m/h}$，或遇到急折返（两段均 $\ge 400\text{ m}$、
间隔 $\ge 240\text{ s}$、夹角余弦 $< -0.45$）时也会切分行程。

### 阶段 3：移动显著性检验（`computeMoveSignificance`）

对每段待输出行程（$m \ge 2$ 点）计算精度加权质心 $(\mu_x, \mu_y)$、卡方统计量、有效标准差、
回转半径（Radius of Gyration）与约化卡方：

$$
\chi^2 = \sum_{k=1}^{m} \frac{(x_k - \mu_x)^2 + (y_k - \mu_y)^2}{v_k}, \qquad
\sigma_{\text{eff}} = \sqrt{\frac{m}{W}}, \qquad
R_g = \sqrt{\frac{\chi^2}{W}}, \qquad
\chi^2_{\nu} = \frac{\chi^2}{2(m - 1)}
$$

同时，当 $m \ge 5$ 且跨度 $< 250\text{ m}$ 时，算法过滤长度 $< 8\text{ m}$ 的微小步长并计算直线度
$\eta = \text{span} / \max(1, \text{gross})$ 与相邻段转向角平均余弦 $\overline{\cos\theta}$。
若有效转向数 $\ge 2$、$\eta < 0.22$ 且 $\overline{\cos\theta} < -0.2$，则判定为往复振荡（`isOscillation`）。

只有同时满足以下 5 个条件，该段行程才被视为显著移动：

1. 累计毛距离 `grossM >= 45 m`；
2. 空间最大跨度 `spanMeters >= max(45, sqrt(5.991) * sigma_eff)`；
3. 回转半径 `rgMeters >= max(18, 0.95 * sigma_eff)`；
4. 约化卡方 `reducedChi2 >= 1.15`；
5. 非往复振荡（`!isOscillation`）。

### 阶段 4：路网可观测性反馈环（`isUnobservableMicroLeg`）

在中国大陆境内，如果某段候选行程在贴路拟合阶段未能获得有效道路匹配（且未发生配额锁定或代理错误），
`isUnobservableMicroLeg()` 会检查其空间跨度：

- 跨度 `< 130 m`；或
- 跨度 `< 220 m` 且全部采样点位于同一区域内。

满足条件时丢弃该微段并重新编号，使全天未实质外出的实体自然进入纯停驻视图，避免画出穿楼短线。

## 3. 3 小时起点回看与 7 天走廊记忆

- **3 小时起点回看（`extendInProgressOrigin`）**：当当前时间窗首点位于区域外、距窗口起点 $\le 45\text{ min}$
  且尚未形成 5 分钟停驻时，会向前回溯最多 `3` 小时（`ORIGIN_LOOKBACK_MS`）的历史条目，
  复用 `CorridorMemoryCache` 中的 `entityEntries`，零额外 WebSocket 请求补全进行中行程的真实出发点。
- **7 天走廊记忆缓存（`CorridorMemoryCache`）**：按实体在内存中缓存 `7` 天历史（TTL `30 min`），
  用于融合 `device_tracker` 遥测字段（匹配窗口 `±20 s`，间隔 `> 90 s` 时仅补入精度 $\le 65\text{ m}$ 且距邻点 $> 45\text{ m}$ 的点），
  并以 `35 m` 去重采样构建走廊样本（要求精度 $\le 100\text{ m}$）。
- **走廊支持度**：`computeCorridorSupport()` 计算候选路线最多 `64` 个均匀采样点落入历史走廊 `140 m` 半径内的比例
  （排除当前行程前后各 `120 s`）。

## 4. 运动学平滑与 G1 回旋曲线回退

- **RTS 双向平滑（`src/geo/kinematics.ts`）**：解耦东/北两轴的常速卡尔曼滤波与 Rauch–Tung–Striebel 反向平滑，
  过程加速度噪声 $Q = 0.35$，位置标准差钳制在 `[6, 180] m`（默认 `22 m`），速度观测方差 `6.25`（速度 $\ge 0.8\text{ m/s}$ 时启用）。
  中间点最大位移不超过 $\min(0.65\sigma_i,\ 35\text{ m})$，首尾端点与区域内点保持原位。
- **Bertolazzi–Frego G1 回旋曲线（`src/geo/clothoid.ts`）**：在未启用贴路或道路匹配失败时作为平滑回退。
  采用 8 点 Gauss–Legendre 求积与 4 步 Newton 迭代求解单变量曲率系数（最大偏角 `1.35 rad`，最小余弦积分 `0.28`）。
  跨距 $> 3500\text{ m}$ 或时间间隔 $> 480\text{ s}$ 时视为断档不插值；无解时回退至向心 Hermite 曲线。

## 5. 多模式道路拟合与防环路修复

当 `enable_road_snap` 为 `true` 时，`RoadSnapService` 按行程特征选择匹配模式：

- **步行（`AMap.Walking`）**：行程总长 $\le 2200\text{ m}$、单步 $\le 1200\text{ m}$、
  步行峰值速度 $< 9.0\text{ km/h}$ 且均速 $< 7.0\text{ km/h}$。
  先以 `25 m` 阈值执行 RDP 抽稀并最多保留 `5` 个锚点，失败时回退代理 `v3/direction/walking`。
- **高频纠偏（`AMap.GraspRoad`）**：点数在 `5..200` 之间，且相邻点全部满足间隔 $\le 45\text{ s}$、距离 $\le 400\text{ m}$。
  结果须同时通过相邻点 $\le 180\text{ m}$、截尾 RMS $\le 120\text{ m}$ 与保真度门控。
- **驾车多策略（`AMap.Driving`）**：使用 `MULTI_POLICIES`（策略 `5`，代理回退 `strategy: "10"`）获取多条候选路线；
  超长行程按最多 `120` 点或 `80 km` 分块。`selectMacroViaSpecs()` 挑选偏离直连线 $> 450\text{ m}$、精度 $\le 75\text{ m}$、
  距首尾 $\ge 850\text{ m}$ 的最多 `6` 个途经点；在直线高速路段（转角 $\le 20^\circ$、速度 $\ge 7.5\text{ m/s}$、双侧 $\ge 220\text{ m}$）
  仅将查询坐标向右法向微偏 `+7 m` 以对齐正向车道。

候选路线由综合代价函数 `pickBestRoute()` 择优（越小越好）：

$$
S = \text{RMS}_{600} + P_{\text{prism}} + P_{\text{heading}} + 10 \cdot T_{\text{km}} - 16 \cos(\Delta\psi_{\text{adj}})
  + 35\left|\ln\frac{t_{\text{route}}}{t_{\text{obs}}}\right| - 45 \cdot r_{\text{hist}} + 16 \cdot \text{rank} + P_{\text{loop}}
$$

- **高架盘旋与伪环路修复（`trimTerminalViaductCoils` / `healSyntheticLoops`）**：
  自动识别首尾累计转角 $\ge 300^\circ$、绕行比 $\ge 2.35$、逆向回退 $\ge 120\text{ m}$ 的匝道盘旋；
  基于 `160 m` 空间网格检测无锚点支撑的交叉、近闭合、反平行及 S 型纽结（豁免合法立交苜蓿叶匝道），
  最多执行 `5` 轮修剪或 `LEAST_DISTANCE` / `MULTI_POLICIES` / `LEAST_TIME` 桥接（缓冲半径 `280/680/1350 m`），
  仅在无路桥可用时剪除间距 $\le 15\text{ m}$ 的同向捏合点。
- **稳态端点与复合步行拼接（`connectTerminalEndpoints`）**：
  修剪主干道过冲后，若端点与真实稳态停驻点相距 `22..550 m`，调用 `AMap.Walking` 拼接步行末梢并通过 `16 m` 回溯消除折返。
  `capTerminalConfidence()` 将步行连接段置信度上限设为 `0.70`、直线连接段设为 `0.64`（高置信度阈值为 `0.72`）。

## 6. 60fps Retina Canvas2D 渲染与回放体验

`src/amap/track-layer.ts` 与 `src/geo/camera-math.ts` 负责高帧率视觉呈现：

- **Retina 双缓冲合成**：`AMap.CustomLayer` 以 `dpr = min(2, devicePixelRatio)` 创建离屏草稿画布，
  整层满不透明度绘制后再按层透明度贴回主画布，消除折线拐角处叠加珠点。
- **四角 Web-Mercator 单应性投影（`buildFrameProjector`）**：每帧仅调用 4 个视口角点加 8 个中心抖动点，
  求解 8×8 线性方程组抵消高德 `Math.round` 量化偏差，以极低地图 API 开销保持亚像素对齐。
- **96 桶渐变与抽稀**：按进度将渐变色离散为 `96` 个桶合批描边，使用 `VIEW_PAD = 24 px` 视口裁剪与 `1.25 px` 边合并。
- **世界空间八度方向箭头（`drawWorldChevrons`）**：按 `stepM = 2^ceil(log2(max(0.25, 52 * metersPerPx)))` 取 2 的幂间距，
  缩放时奇数索引平滑淡入淡出，上限 `4000` 个。
- **起终徽章**：绿色 `起`（`#10b981`）与靛蓝 `终`（`#6366f1`）；两徽章间距 $< 22\text{ px}$ 时合并为深色 `起·终` 胶囊（`#0f172a`）。
- **阻尼跟随缩放（`buildPlaybackZoomProfile`）**：基于 `81` 个进度节点计算基础缩放，经过一维形态学开闭滤波、
  `0.26` 死区平台锁存与两次二项式平滑，并按倍速施加阻尼系数 `clamp(speed^-0.82, 0.22, 1)`。

### 时间轴控件（`src/components/amap-timeline.ts`）

- **时间范围**：支持 `6h`、`12h`、`24h`、`48h` 四档切换。
- **单行连续倍速条**：取消预设挡位，提供对数滑块（`0.25×–8×`，5 个八度）、`−`/`+` 微调按钮、
  可点击输入的数字芯片（`0.1×–16×`）、滚轮调速以及双击恢复 `1×`。
- **纯停驻视图**：当有效轨迹仅剩 `1` 个稳态点时，隐藏播放、进度条、倍速条与置信度卡片，
  仅展示 `一直在 <地点> · 该时段位置未移动，暂无可回放轨迹` 与区域驻留列表。
- **置信度构成卡片**：按距离加权展示总体置信度百分比、`实测` 与 `导航模拟` 占比条、
  可选 `历史走廊校准` 标签，以及贴路失败时的平滑曲线回退说明。

## 7. 参考文献

- Han, S., & Rizos, C. (1995). *Standardization of the variance-covariance matrix for GPS rapid static positioning*.
  Geomatics Research Australasia, 62, 37–54.
- Benhamou, S. (2004). *How to reliably estimate the tortuosity of an animal's path: straightness, sinuosity, or fractal
  dimension?* Journal of Theoretical Biology, 229(2), 209–220.
- González, M. C., Hidalgo, C. A., & Barabási, A.-L. (2008). *Understanding individual human mobility patterns*.
  Nature, 453(7196), 779–782.
- Spaccapietra, S., Parent, C., Damiani, M. L., de Macêdo, J. A. F., Porto, F., & Vangenot, C. (2008).
  *A conceptual view on trajectories*. Data & Knowledge Engineering, 65(1), 126–146.
- Palma, A. T., Bogorny, V., Kuijpers, B., & Alvares, L. O. (2008). *A clustering-based approach for discovering
  interesting places in trajectories*. Proceedings of the 2008 ACM Symposium on Applied Computing (SAC), 863–868.
- Newson, P., & Krumm, J. (2009). *Hidden Markov map matching through noise and sparseness*.
  Proceedings of the 17th ACM SIGSPATIAL International Conference on Advances in Geographic Information Systems.
- Bertolazzi, E., & Frego, M. (2015). *G1 fitting with clothoids*.
  Mathematical Methods in the Applied Sciences, 38(5), 881–897.
- Aslak, U., & Alessandretti, L. (2020). *Infostop: Scalable stop-location detection in multi-user mobility data*.
  arXiv:2003.14370.
