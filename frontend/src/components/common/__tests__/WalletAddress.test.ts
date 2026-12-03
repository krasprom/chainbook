import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import WalletAddress from '@/components/common/WalletAddress.vue';

// A base58 pubkey so the component treats it as a real address.
const ADDR = 'HRvUxVzm3jeugkQ6rDiW9GypReF4miv3B8aWddQyH5fy';

describe('WalletAddress contact icon', () => {
  it('shows the contact icon when contact=true and a label is present', () => {
    const wrap = mount(WalletAddress, {
      props: { address: ADDR, label: 'Coinbase', contact: true },
    });
    expect(wrap.find('[data-testid="contact-icon"]').exists()).toBe(true);
    expect(wrap.text()).toContain('Coinbase');
  });

  it('does NOT show the icon when contact=false', () => {
    const wrap = mount(WalletAddress, {
      props: { address: ADDR, label: 'Jupiter', contact: false },
    });
    expect(wrap.find('[data-testid="contact-icon"]').exists()).toBe(false);
  });

  it('does NOT show the icon when there is no label (raw address, even if contact=true)', () => {
    const wrap = mount(WalletAddress, {
      props: { address: ADDR, contact: true },
    });
    expect(wrap.find('[data-testid="contact-icon"]').exists()).toBe(false);
  });

  it('defaults to no icon when the contact prop is omitted', () => {
    const wrap = mount(WalletAddress, {
      props: { address: ADDR, label: 'Coinbase' },
    });
    expect(wrap.find('[data-testid="contact-icon"]').exists()).toBe(false);
  });
});
