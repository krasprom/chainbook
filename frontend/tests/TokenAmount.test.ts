import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import TokenAmount from '@/components/common/TokenAmount.vue';

describe('TokenAmount', () => {
  it('renders + sign and symbol for IN', () => {
    const w = mount(TokenAmount, {
      props: { amount: '1000', symbol: 'USDC', direction: 'in' },
    });
    expect(w.text()).toContain('+');
    expect(w.text()).toContain('USDC');
    expect(w.classes()).toContain('in');
  });

  it('renders − sign for OUT', () => {
    const w = mount(TokenAmount, {
      props: { amount: '15.52', symbol: 'JitoSOL', direction: 'out' },
    });
    expect(w.text()).toMatch(/−/);
    expect(w.text()).toContain('JitoSOL');
    expect(w.classes()).toContain('out');
  });

  it('falls back to em-dash when symbol is null', () => {
    const w = mount(TokenAmount, {
      props: { amount: '1', symbol: null, direction: 'in' },
    });
    expect(w.text()).toContain('—');
  });
});
