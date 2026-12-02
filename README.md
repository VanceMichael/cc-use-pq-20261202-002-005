# 委托食品批次台账

品牌方、代工厂和门店可以分别记录办理事实，按产品批次查到当时的委托版本、标签与出货去向。数据保存在本地 SQLite 库。本服务使用约定的办理规则、人工查验资料与合成样本，可用于联调业务流程。

## 启动

使用 Node.js 22.13 或更高版本。首次准备开发环境时按锁文件安装工具依赖。已准备的环境可直接运行：

```sh
npm run build
npm start
```

服务绑定 `127.0.0.1`，端口由 `PORT` 指定，默认 8080。数据库路径由 `COMMISSIONED_DB` 指定，默认 `var/lots.sqlite`。应将数据库及其旁文件放在服务账户私有的目录中。

通过 `COMMISSIONED_STAFF_FILE` 提供本地 JSON 数组，每条记录包含唯一的 `id`、机构编号 `org`、`role` 和至少 24 个字符的随机 `secret`，凭据由部署方生成并保管。岗位有 `registry`（登记台）、`brand`（委托方）、`plant`（生产方）、`lab`（厂内质量组）、`warehouse`（厂内库房或门店）、`regulator`（属地收件台）和 `carrier`（承运方）。属地账号的机构编号是县编号，其他岗位使用其企业或门店编号，承运方使用承运企业编号。未提供人员文件时，只开放健康检查和已有放行批次的公开追溯。

## 办理方式

所有写入走 `POST /commands/<名称>`，正文为 JSON，每条请求须带本岗位生成的 `request` 编号。重发同内容返回原回执。带 `version` 的写入基于读回的当前 `revision`。除工作日日历和报表日期外，时间字段用带毫秒的 UTC ISO 时间。查件接口以 `GET /desk/` 开头。岗位接口都需带 `Authorization: Bearer …`。

| 工作 | 写入命令和关键业务字段 | 回查 |
| --- | --- | --- |
| 登记主体与许可 | `register-party` 用 `party,type,name,address,contact,county`；`grant-permit` 用 `party,permit,categories,validFrom,validUntil`；`revoke-permit` 登记取消生效时间 `effectiveAt`；`update-contact` 变更主体地址与联系方式。 | `party/<编号>`、`compliance` |
| 委托和变更 | `propose-agreement` 指定 `agreement,plant,terms`。条款含 `product,category,brandPermit,plantPermit,validFrom,validUntil,maxUnits,metrics`。每个检验项有 `name,unit,minimum,maximum`。受托方用 `sign-agreement` 签署具体版本及 `fingerprint`。`amend-agreement` 提交新条款，`end-agreement` 终止新批次登记。 | `agreement/<编号>`、`capacity/<签署版本>`、`relationship/<签署版本>` |
| 分别申报 | `file-report` 用 `agreementVersion,sentAt,document`，退回重报加当前 `version`；属地用 `decide-report` 登记受理或退回，`set-calendar` 给 `offsetMinutes,working,holidays`。没有配置时使用北京时间和周一至周五。首次送报后保留当次计算的截止日。 | `filings`、`county-history/<委托编号>` |
| 标签核准 | `create-artwork` 指明 `artwork,agreementVersion,brand,plant,customerContact`，两个主体对象填写 `heading,name,address`。双方用 `approve-artwork` 确认同一个指纹，可用 `retire-artwork` 停用。 | `artwork/<编号>` |
| 生产和查验 | `open-lot` 登记 `lot,agreement,agreementVersion,artwork,produced,producedAt,sources`。每个来源有 `supplier,supplierLot,material,quantityGrams`。检验用 `record-inspection`，包含 `inspection,report,collectedAt,readings`，读数采用委托规定的整数单位。实贴清点用 `check-packaging`，含 `proof,printRun,artworkFingerprint,printed,applied,retained,destroyed,witnessedAt,statement`。 | `lot/<编号>`、`sources/<供方>?lot=<来源批次>`、`work` |
| 偏差整改 | 生产方或质量组用 `report-deviation` 登记 `lot,deviation,category,observedAt,observation`。生产方以 `submit-remedy` 交 `performedAt,document,summary`。品牌方在 `review-remedy` 核对材料编号，选择 `accept` 或 `return`。整改后的放行使用相应的新检验和清点。 | `deviation/<编号>`、`deviations` |
| 放行 | 委托方用 `release-lot` 核对 `lot,inspection,inspectionFingerprint,packagingProof`，也可用 `reject-lot` 记录拒绝理由。 | `lot/<编号>`、`lot-history/<编号>?after=…&limit=…` |
| 分拨与收件 | 委托方维护 `add-receiver` 与 `suspend-receiver`；库房用 `dispatch` 指定 `dispatch,docket,receiver,lines`，每行带 `lot,qty,version`。收货方用 `sign-dispatch` 记录 `code,signedAt` 以及每行的 `lot,received,refused`。未签收且无实物处置的发货单可通过 `cancel-dispatch` 撤销。 | `dispatch/<编号>`、`receivers`、`work` |
| 隔离与召回 | 用 `hold-stock` 与 `lift-hold` 管理厂内隔离。委托方用 `raise-recall` 指定 `recall,scope,reason`。范围按 `lot`、`artwork` 或 `source`，用 `ref` 指批号或标签号；以来源召回时另填 `supplier`。厂内以 `confirm-containment` 清点未出货实物，出货件用 `file-recovery` 按发货行、位置和处置凭据记录实物。核对全部数量后用 `close-recall` 结案。 | `recall/<编号>`、`recalls`、`activity?from=…&until=…` |
| 配送温控缺段核查 | 承运方或运单相关岗位用 `register-transport` 登记 `transport,dispatch,carrier,document`、各批次在车上区间 `windows` 与运输区间 `segments`（每段含 `startAt,endAt,readings[{at,value}]` 和显式 `gaps`，可挂 `lines`）；`supplement-transport` 以新 `evidence` 批次补交或更正记录（`kind` 为 `supplement`/`correction`），与已登记封车、签收装卸时间冲突的资料会原样保留并标 `conflicts`。门店签收后用 `open-temperature-case` 按签收行登记 `case,lines[{lot,retained}]` 待查留置（`retained` 不超过 `received`）。质量组用 `verify-temperature` 提交 `verification` 与可选 `rulings[{evidence,ruling}]`，系统按区间重叠和条款温度阈值逐批判定 `clear/affected/conflicted/unknown` 并给出受影响资料溯源；`record-temp-reinspection` 对指定地点仍留置的一部分货登记 `units,location,report,readings`。品牌用 `release-temperature` 凭最新核验指纹按 `lines[{lot,units,reinspection?}]` 解除数量，超过当前证据可证明量或复检通过量会被拒；门店或厂内库房用 `return-temperature` 登记 `returns[{id,lot,units,reference}]` 实际退回。`reconfirm-intervals` 重新确认合同事先约定的运输区间。 | `temperature-case/<编号>`、`temperature-cases`、`transport/<编号>`、`waybill/<运单>`、`dispatch/<编号>`（内含 `temperature` 运单核对）、`/desk/work`（门店含 `temperatureCases`）、`lot/<编号>`（含 `temperatureCases`） |

消费者可用 `GET /trace/lot/<编号>` 查已放行批次当时的标签信息与召回提示。生产、检验、分拨、申报资料通过各岗位的独立入口办理。分拨活动报表按 UTC 日和传入的左闭右开区间统计，拒收与未收到数量分别计入。召回期间无论新旧放行记录，命中的批次均停止分拨。结案保留该批次的召回提示和已确认的处置历史。

## 配送温控缺段核查

温控阈值取自合成产品签署条款 `terms.metrics` 中名称或单位指向温度的检验项（如 `transport-temperature`，单位 `C`，整数上下限）；登记运输资料时也可用 `metric` 指定条款中的具体项目。温度判定只按运输区间与读数逐段做区间重叠，不使用全程平均值：

1. 门店先按实际收件调用 `sign-dispatch`（实收、拒收、少件照旧），再对需要核查温控事实的签收行调用 `open-temperature-case`，把数量另记为 `retained` 待查留置；`retained` 不得超过该行 `received`，拒收和少件不进入核查。
2. `register-transport` 登记运单的运输区间：`windows` 给出每个批次（发货行）各自在车上的起止时间，`segments` 给出承运区间、读数与显式 `gaps`；区间可挂 `lines` 说明该段载有哪些批次。缺段与某批次在车上区间重叠时，该批判为 `affected`；区间被后续合规连续记录填平且重新核验后才转为 `clear`。
3. `supplement-transport` 的补交/更正资料作为新证据批次追加，不覆盖原记录。资料时间越出已登记的 `sealedAt`（装车封车）到 `arrival.signedAt`（签收卸车）区间，或读数/装卸时间与之矛盾时，批次带 `conflicts` 保存；核验时可用 `rulings` 采信或驳回，未采信的冲突材料不能证明缺段。
4. `verify-temperature` 生成带指纹的逐批结论，列出影响某份货的具体资料批次、区间和原因（`analysis.lines[].impacts`）。`record-temp-reinspection` 由质量组对仍在指定地点留置的一部分货复检，读数须包含适用温度阈值项，合格数量计入该批可解除额度。
5. `release-temperature` 由品牌按实物和适用条款决定解除数量：累计解除不得超过当前核验的证据可证明量与合格复检量之和，且必须基于本案最新核验且指纹与当前资料一致。补送更正或 `reconfirm-intervals` 重新确认约定区间后，旧核验指纹失效，旧决定不能放行新范围以外的货；原 `release-lot` 放行与 `sign-dispatch` 签收记录始终保留。
6. `return-temperature` 登记从留置池实际退回的数量，满足 `released + returned + 本次 ≤ retained`；在途少件和未实收数量永远不能计作退回或可再处置。运单核对恒等式为 `实收 = 可用 + 实际退回 + 等待证据`，其中温控口径 `可用 = received - returned - pending`。
7. 温控限制与召回限制相互独立、同时展示：运单视图每行给出 `tempState`、核验溯源、`recalls` 与综合 `sellable`；批次处于有效召回时 `sellable` 为 0，解除温控留置不会清除召回停止销售。门店（`warehouse`@收货机构）、品牌（`brand`）、工厂（`plant`/`lab` 及 `warehouse`@生产机构）均可经 `GET /desk/dispatch/<运单>` 或 `GET /desk/waybill/<运单>` 核对，承运方可经 `GET /desk/temperature-case/<案卷>` 与 `/desk/transport/<编号>` 查看本企业资料。

## 验证

`npm test` 使用临时数据库，覆盖双方确认、地方工作日、标签变更、整改后复检、分拨互斥、签收差异、召回恢复和配送温控缺段核查（区间归因、补交冲突、复检与范围解除、退回对账、召回叠加、重启幂等）。`npm run accept` 在构建后走独立 HTTP 实例，执行委托、检验放行、门店签收、召回和服务重开。测试凭据在进程内临时生成。
