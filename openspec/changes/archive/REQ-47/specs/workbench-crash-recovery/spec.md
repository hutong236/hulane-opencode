## ADDED Requirements

### Requirement: 恢复发现清理与 parked 运行出口保留
系统 SHALL 提供恢复发现的单条删除（含 open 发现——业主全量可删决策覆盖；open 发现被删除
而其运行仍在 needs_attention 时，运行 SHALL 保持在 parked 态，唯一出口是既有的受控恢复
恢复路由）与批量清理：批量 DELETE /api/recovery/operations?status=resolved|dismissed&
before=<ISO> SHALL 只清除已处置发现并返回 {deleted: n}，status=open MUST 以 400 拒绝——
批量通道永不批量掩盖未处置的崩溃发现。发现行被删除时其操作日志随行消失，由业主决策覆盖。

#### Scenario: 已处置发现单删与批量清理
- WHEN 对 resolved 发现发起单条 DELETE，再以 status=resolved,dismissed 与 before 批量清理
- THEN 单条返回 204，批量返回 {deleted: n} 且只含已处置行

#### Scenario: open 发现批量拒绝与单删后出口
- WHEN 批量 DELETE 携带 status=open
- THEN 返回 400；当 open 发现被单条 DELETE 而其运行 parked 时，运行保持 needs_attention，
  受控恢复路由可将其恢复
