import { describe, it, expect, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import TransferActionsMenu from '@/components/transfers/TransferActionsMenu.vue';
import type { Transfer } from '@/types/api';

const VOTE = '5afRnmkFn1pRU9oussqwk1RRBVyoDgUkL16Jz4qNf574';
const OTHER = 'HRvUxVzm3jeugkQ6rDiW9GypReF4miv3B8aWddQyH5fy';

function transfer(over: Partial<Transfer>): Transfer {
  return {
    id: 't1',
    signature: '5UqhQWC8bbSig',
    direction: 'out',
    fromAddress: VOTE,
    toAddress: OTHER,
    type: 'TRANSFER',
    isBlocked: false,
    note: null,
    counterpartyLabel: null,
    ...over,
  } as unknown as Transfer;
}

async function menuText(t: Transfer): Promise<string> {
  const wrap = mount(TransferActionsMenu, { props: { transfer: t } });
  await wrap.find('button').trigger('click');
  return wrap.find('[role="menu"]').text();
}

describe('TransferActionsMenu', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('offers counterparty and signature actions on a regular row', async () => {
    const text = await menuText(transfer({}));
    expect(text).toContain('View counterparty on Solscan');
    expect(text).toContain('Copy signature');
    expect(text).toContain('Block this counterparty');
  });

  it('hides counterparty and signature actions on an epoch row with no counterparty', async () => {
    const text = await menuText(transfer({ signature: `epoch:581:VALIDATOR_UNRECONCILED:${VOTE}`, toAddress: '', type: 'VALIDATOR_UNRECONCILED' }));
    for (const item of ['View counterparty on Solscan', 'Copy counterparty address', 'Save counterparty as contact', 'Block this counterparty', 'Copy signature']) {
      expect(text).not.toContain(item);
    }
    expect(text).toContain('Add note');
  });
});
