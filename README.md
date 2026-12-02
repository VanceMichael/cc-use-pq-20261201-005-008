# 辅助器具服务站

供基层服务站办理器具适配与借用。受理人员登记申请，评估人员录入尺寸和承载需求，库管检查设备，工作人员可以用一笔预约同时锁定器具与试配时段。试配完成后登记交接回单。归还后的器具需通过检查才能再次预约。已发出停用通知的器具在退回后留在维修区，主管解除通知后还需由库管复检。

## 运行

需要 Node.js 22 或更高版本。构建环境用锁文件安装依赖，执行 `npm run build` 后以 `npm start` 启动服务。服务默认只监听 `127.0.0.1:8080`。

- `STATION_STAFF_FILE` 指向部署者提供的 JSON 数组。每项有 `id`、`station`、`role` 和 `token`；同站编号唯一，令牌由部署者安全生成和保管。角色为 `intake`、`assessor`、`stock`、`dispatch`、`supervisor`。
- `STATION_JOURNAL` 指向站点数据文件，默认 `var/station.json`。将文件放在服务账户独占的本地磁盘上。一个数据文件由一个进程持有，运维时应使用一致的文件路径。
- 除 `GET /health` 外，各路径要求 `Authorization: Bearer …`。令牌绑定站点和角色，业务记录按站点隔离。

## 操作

所有写入使用 `POST /commands/<操作名>` 和 JSON 请求体。每个请求携带客户端生成的 `requestId`。同一工作人员以相同编号重试同一请求时收到原回执。带版本号的操作必须使用当前记录版本，冲突时重新读取业务记录。时间统一使用含毫秒的 UTC ISO 格式。创建申请和器具时的内部编号与实际交接回单编号可以分别管理。

| 业务 | 操作 | 主要字段 |
| --- | --- | --- |
| 受理申请 | `openCase` | `id`、`applicant`（`reference`、`contactChannel`、`district`）、`requestedKind`、`priority`、`targetAt` |
| 记录评估 | `assess` | `caseId`、`caseVersion`、`profile`（`kind`、`minWidthMm`、`maxWidthMm`、`loadKg`、`requiredFeatures`）、`evidence` |
| 登记与检查 | `registerAsset`、`inspect` | 登记时提供 `id`、`serial`、`kind`、`widthMm`、`loadKg`、`features`。检查时提供 `assetId`、`assetVersion`、`passed`、`note`。 |
| 开放时段 | `addSlot` | `id`、`specialist`、`kinds`、`startsAt`、`endsAt` |
| 办理预约 | `reserve` | 申请、器具和时段的编号及版本，即 `caseId`、`caseVersion`、`assetId`、`assetVersion`、`slotId`、`slotVersion`。 |
| 试配和交接 | `fit`、`handover` | 试配记录结果 `satisfactory` 和依据 `evidence`；交接记录 `serial`、`dueAt` 和 `receipt`。两者均携带申请编号和版本。 |
| 归还和清点 | `acceptReturn`、`clearReturn` | 归还核对 `serial`，登记 `receipt` 和 `condition`。清点填写 `passed` 和 `note`。 |
| 停用和解除 | `withdrawAsset`、`clearWithdrawal` | `assetId`、`assetVersion`、`notice`、`reason` |
| 修改、转介和释放 | `correctCase`、`redirect`、`release`、`expire`、`cancelFitting` | 携带申请编号和版本。修改填新截止时间、优先级、联系渠道和原因。转介填接收站与原因。取消与释放记录原因。 |
| 评估订正 | `recordCorrection`、`confirmCorrection`、`withdrawCorrection`、`bindReplacement`、`choosePlan` | 订正携带 `correctionId`、`caseId`、`caseVersion`、`profile`（新门宽/承重参数）、`reason`；确认可带核验后的 `profile`、`verificationNote` 以及 `refitRequired`/`fittingStillValid`。替换绑定带 `assetId`、`assetVersion`（`bindReplacement` 的 `slotId` 可省略，默认保留时段）；`choosePlan` 另带 `slotId`、`slotVersion`。 |

器具类别为 `walker`、`wheelchair`、`bathing-chair`，优先级为 `routine` 和 `urgent`。本服务保存工作人员提交的适配参数，具体参数由站点人员确定。

## 评估订正（新门宽 / 承重变化）

已预约家庭报告新出现的门宽限制或承重需要时，使用评估订正保留原预约与原评估依据，而不是直接撤约：

1. 受理、评估、交接或主管人员用 `recordCorrection` 登记报告，订正状态为 `pending`（待核实）。原申请状态、原 `assessment`、原 `hold`（器具与时段）均不改变；同一申请同时只允许一条待核实订正。
2. 评估员用 `confirmCorrection` 核实（可提交复测后的 `profile`），或用 `withdrawCorrection` 撤回报告。待核实期间 `assess`、`reserve`、`fit`、`handover` 都会以 `correction_pending` 拒绝，柜台不能凭原条件继续试配或发放。
3. 确认后按当前占用自动分流，并在订正记录与申请历史中留有依据：
   - 原器具与原时段仍满足新参数：订正决策 `retain-original`，生成新的评估修订版并把 `hold.assessmentRevision` 指到新版本，原器具和专员时段继续使用，版本与占用不变。
   - 原器具不再适配、时段可保留：决策 `await-replacement`，原器具退回 `available` 池，申请进入 `awaiting-replacement`，`hold` 只保留 `slotId`（保住专员时段与原承诺到期时间）。受理员用 `bindReplacement` 绑定当前 `available` 且通过新参数匹配的器具；实际占用以写入时的状态和版本为准（`equipment_mismatch`/`unavailable`/`stale_version`）。
   - 同一保留时段无法完成替换、家属改选其他方案：用 `choosePlan` 确认候选方案。选保留时段即等价于 `bindReplacement`；选其他时段时，原保留时段按当前时间释放为 `available` 或 `cancelled`，新器具与新时段原子锁定，新承诺窗口重新计算。
   - 等待期间家属再次发现另一处限制：对同一申请再 `recordCorrection` 一条新订正；前一条确认不会自动适用于后一条，绑定/改选前新订正必须先确认或撤回。等待中的原器具收到 `withdrawAsset` 停用通知时，按既有停用流程脱离申请，候选查询自动排除该器具。
   - 已完成满意试配但尚未交付（申请为 `fitting`）：默认要求有效复试，决策 `refit-required` 并设置 `pendingRefitCorrectionId`，`handover` 以 `refit_required` 拒绝；再次 `fit` 记录有效复试后解除。原试配记录移入 `fittingHistory` 保留，最新记录仍在 `fitting`。若评估员确认新条件不影响既有试配，确认时带 `fittingStillValid: true`（或 `refitRequired: false`），决策为 `fitting-retained`，交接可沿用原试配记录。
   - 交接回单已签（`on-loan`/`returning`/`closed`）：订正自动为 `follow-up` 范围，确认/撤回只记录随访核对结论，绝不改写 `handover`、回单或当前评估依据；归还与清点流程照常。
4. 原承诺（保留时段的 `hold.expiresAt`）到期后，可用 `expire` 结束等待（时段按时间置为 `cancelled`，申请回到 `assessed` 并保留订正后的依据）；受理员也可提前 `release` 保留时段。

为兼容不同调用习惯，订正操作同时注册了别名命令：`openCorrection`/`reportCorrection`/`createCorrection`/`addCorrection`/`submitCorrection`/`requestCorrection`/`fileCorrection`/`assessmentCorrection`/`recordAssessmentCorrection`/`recordAssessmentChange`/`reportAssessmentChange`/`createAssessmentChange`/`changeAssessment`/`assessCorrection`/`logCorrection`（登记），`verifyCorrection`/`reviewCorrection`/`approveCorrection`/`resolveCorrection`/`completeCorrection`/`confirmAssessmentCorrection`/`confirmAssessmentChange`/`verifyAssessmentChange`/`approveAssessmentChange`（确认），`cancelCorrection`/`rejectCorrection`/`closeCorrection`/`retractCorrection`/`withdrawAssessmentChange`（撤回），`replaceAsset`/`attachAsset`/`bindAsset`/`swapAsset`/`substituteAsset`/`replaceAllocation`/`attachReplacement`/`applyReplacement`/`reserveReplacement`/`reserveReplacementAsset`/`claimReplacement`/`bindReplacementAsset`（绑定替换器具），`selectPlan`/`chooseCandidate`/`confirmPlan`/`selectCandidate`/`pickPlan`/`confirmSelection`/`selectAllocation`/`confirmAllocation`/`rebook`/`changePlan`/`changeAppointment`/`reschedule`/`chooseReplacement`/`confirmAlternative`（改选方案），以及 `refit`/`recordRefit`/`registerRefit`（有效复试，等价于带订正标记的 `fit`）、`confirmFittingValid`/`certifyFittingStillValid`（确认既有试配可继续）、`recordFollowUp`/`logFollowUpCorrection`/`verifyFollowUp`（已交接后的随访订正）。

## 查询与检查

`/desk` 按角色给出待办（订正相关待办会给出 `verify-correction`、`record-refit`、`bind-replacement-or-choose-plan` 等下一动作及 `blockingCode`/`blockingReason`），`/cases/<id>` 查看申请（含 `assessment` 当前依据、`currentBasis.source`（`assessment` 或 `correction:<id>`）、`corrections` 订正全记录、`assessmentHistory`/`fittingHistory` 保留依据、`guidance` 下一项动作与不能继续的原因、`retainedSlot` 等待替换时保留的时段），`/cases/<id>/corrections` 查看该申请订正，`/cases/<id>/plans` 查看适配候选（`awaiting-replacement` 状态下额外返回 `retained` 保留时段与 `retainedCandidates` 可直接绑定到该时段的器具），`/corrections?status=pending&scope=appointment|follow-up` 与 `/corrections/<id>` 跨申请查询订正，`/schedule/preview` 用当前库存与时段生成排班预览。预览不占用资源，预约通过写入命令确认。`/stock` 和 `/stock/capacity` 查看器具状态及数量，`/calendar?from=…&until=…` 查看时段（占用中的时段附带 `caseStatus` 与订正状态），`/exceptions` 查看逾期、待检查记录以及 `pendingCorrections`、`followUpCorrections`、`awaitingReplacement`、`refitPending` 订正待办。`/custody` 按回单追踪交接和归还（含 `followUpPending`），`/custody/receipts/<id>` 按编号查询。主管可回查申请或器具记录，以及 `/reports/activity?from=…&until=…` 的办理变化（新订正动作计入 `actions`）。报表区间左闭右开，当前待办按当前已提交数据计算。

执行 `npm test` 检查业务边界及冲突处理。完成构建后，`npm run accept` 使用临时站点数据走一遍 HTTP 流程，核对预约、停用、退回以及关停重开后的回执。
