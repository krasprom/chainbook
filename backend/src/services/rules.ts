/**
 * Rules engine. Returns Drizzle filter conditions for the transfers query and
 * a row-level group-label resolver. Replaces the earlier raw-SQL fragment
 * splicer once routes/transfers.ts moved to drizzle.
 *
 * Filter rules (translate to WHERE clauses):
 *   - hide_fee                    → t.type != 'FEE'
 *   - hide_below_amount {threshold_usd} →
 *         (t.amount * t.price_usd) >= threshold OR t.price_usd IS NULL
 *   - hide_nft                    → t.type NOT IN (BUY_NFT, SELL_NFT, ...)
 *   - hide_type {type: string}    → t.type != $type
 *
 * Display rules (returned as metadata; the frontend collapses on-screen):
 *   - group_transfers {types}     → label = 'TRANSFER' for matching types
 *   - group_nft {types}           → label = 'NFT'      for matching types
 */
import { eq, ne, notInArray, or, isNull, sql, type SQL } from 'drizzle-orm';
import { getDb } from '../db/db.js';
import { rules as rulesTable, transfers, type Rule } from '../db/schema.js';

const NFT_TYPES = [
  'BUY_NFT',
  'SELL_NFT',
  'BUY_BID_NFT',
  'SELL_BID_NFT',
  'NFT_TRANSFER',
];

export interface CompiledRules {
  /** Filter conditions to AND into the WHERE clause. */
  filters: SQL[];
  /** Display rules — applied to each row before the response is sent. */
  groups: Array<{ label: string; types: Set<string> }>;
}

export async function loadRulesFor(userId: string): Promise<Rule[]> {
  const db = getDb();
  return db
    .select()
    .from(rulesTable)
    .where(sql`${rulesTable.userId} = ${userId} AND ${rulesTable.enabled} = TRUE`);
}

export function compileRules(rules: Rule[]): CompiledRules {
  const filters: SQL[] = [];
  const groups: CompiledRules['groups'] = [];

  for (const rule of rules) {
    switch (rule.ruleType) {
      // hide_fee was removed from global rules — it's now a local Transfers
      // toggle. Old user rows may still exist in DB; ignore them.
      case 'hide_fee':
        break;

      case 'hide_below_amount': {
        const threshold = Number((rule.config as { threshold_usd?: number })?.threshold_usd);
        if (Number.isFinite(threshold) && threshold > 0) {
          const cond = or(
            isNull(transfers.priceUsd),
            sql`(${transfers.amount} * ${transfers.priceUsd}) >= ${threshold}`,
          );
          if (cond) filters.push(cond);
        }
        break;
      }

      case 'hide_nft':
        filters.push(notInArray(transfers.type, NFT_TYPES));
        break;

      case 'hide_type': {
        const type = (rule.config as { type?: string })?.type;
        if (typeof type === 'string' && type.length > 0) {
          filters.push(ne(transfers.type, type));
        }
        break;
      }

      case 'group_transfers': {
        const types = (rule.config as { types?: string[] })?.types ?? [];
        if (types.length > 0) groups.push({ label: 'TRANSFER', types: new Set(types) });
        break;
      }

      case 'group_nft': {
        const types = (rule.config as { types?: string[] })?.types ?? NFT_TYPES;
        if (types.length > 0) groups.push({ label: 'NFT', types: new Set(types) });
        break;
      }
    }
  }

  return { filters, groups };
}

/** For a given transfer type, return the group label if any group rule applies. */
export function resolveGroupLabel(
  groups: CompiledRules['groups'],
  type: string,
): string | null {
  for (const g of groups) if (g.types.has(type)) return g.label;
  return null;
}

// Suppress "unused" lint where `eq` is exported only for potential future use
void eq;
