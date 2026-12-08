export const ASSET_KINDS = ['server', 'database', 'network'] as const;
export type AssetKind = (typeof ASSET_KINDS)[number];

export const ENVIRONMENTS = ['dev', 'test', 'prod'] as const;
export type Environment = (typeof ENVIRONMENTS)[number];

export interface Asset {
  id: string;
  name: string;
  kind: AssetKind;
  owner: string;
  environment: Environment;
}

/** Fixed, credential-free sandbox data. REQ-001 v2: every asset carries its deployment environment. */
const SEED_ASSETS: readonly Asset[] = [
  { id: 'asset-001', name: 'payments-api', kind: 'server', owner: 'payments', environment: 'prod' },
  { id: 'asset-002', name: 'orders-db', kind: 'database', owner: 'orders', environment: 'dev' },
  { id: 'asset-003', name: 'edge-router', kind: 'network', owner: 'platform', environment: 'test' },
];

/** A fresh copy per application instance, so two fixtures can never share mutable rows. */
export function seedAssets(): Asset[] {
  return SEED_ASSETS.map(asset => ({ ...asset }));
}
