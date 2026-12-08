/**
 * The REQ-001 E2E suite, declared in code (D5): the suite id and version are part of the artifact, every run
 * freezes an immutable snapshot of this object into its `test_runs` row, and the sha256 of that snapshot is
 * stored beside it. Twelve cases cover the three REQ-001 service contracts (write + read, exact environment
 * filter, unknown/missing environment refusals, the 409 mismatch), the cross-service AC4 chain and the
 * availability probe. Every case names its owning service so any failure says whom to blame.
 */

export type IntegrationService = 'cmdb' | 'automation' | 'monitoring' | 'cross-service';

export interface SuiteCase {
  id: string;
  title: string;
  service: IntegrationService;
  /** The case-level budget (10s). A request inside a case gets at most 5s. */
  timeoutMs: number;
}

export interface SuiteDefinition {
  suiteId: string;
  suiteVersion: number;
  title: string;
  description: string;
  /** The REQ-001 environments the suite validates against; kept in step with the example contract. */
  environments: string[];
  cases: SuiteCase[];
}

export const REQ001_SUITE: SuiteDefinition = {
  suiteId: 'req-001-e2e',
  suiteVersion: 3,
  title: 'REQ-001 业务链路验证',
  description: '真实 HTTP 驱动 CMDB/Automation/Monitoring 三示例,机判校验 REQ-001 环境闭环契约。',
  environments: ['dev', 'test', 'prod'],
  cases: [
    { id: 'it-01', title: 'CMDB 健康与契约装载', service: 'cmdb', timeoutMs: 10_000 },
    { id: 'it-02', title: 'CMDB 资产写入与回读', service: 'cmdb', timeoutMs: 10_000 },
    { id: 'it-03', title: 'CMDB 未知与缺失环境拒绝', service: 'cmdb', timeoutMs: 10_000 },
    { id: 'it-04', title: 'Automation 健康与契约装载', service: 'automation', timeoutMs: 10_000 },
    { id: 'it-05', title: 'Automation 环境不一致 409', service: 'automation', timeoutMs: 10_000 },
    { id: 'it-06', title: 'Automation prod 运行记录', service: 'automation', timeoutMs: 10_000 },
    { id: 'it-07', title: 'Monitoring 健康与契约装载', service: 'monitoring', timeoutMs: 10_000 },
    { id: 'it-08', title: 'Monitoring 环境精确过滤', service: 'monitoring', timeoutMs: 10_000 },
    { id: 'it-09', title: 'Monitoring 未知环境拒绝', service: 'monitoring', timeoutMs: 10_000 },
    { id: 'it-10', title: '跨服务 prod 链路对账', service: 'cross-service', timeoutMs: 15_000 },
    { id: 'it-11', title: '跨服务缺失环境拒绝', service: 'cross-service', timeoutMs: 10_000 },
    { id: 'it-12', title: '三服务可用性探测', service: 'cross-service', timeoutMs: 10_000 },
  ],
};
