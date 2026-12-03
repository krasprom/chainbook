import { describe, it, expect, beforeEach, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { ApiHttpError } from '@/api/client';

const VOTE = '5afRnmkFn1pRU9oussqwk1RRBVyoDgUkL16Jz4qNf574';
const IDENTITY = '3x9nibnhgBHWKMRiGnsXJELRBjviQpKyigfrXtKW27KJ';

const push = vi.fn();
vi.mock('vue-router', () => ({ useRouter: () => ({ push }) }));
const create = vi.fn();
const createValidator = vi.fn();
vi.mock('@/composables/useWallets', () => ({ useWallets: () => ({ create, createValidator }) }));

const { default: OnboardingWizard } = await import('@/components/onboarding/OnboardingWizard.vue');

async function submitIdentity() {
  const wrap = mount(OnboardingWizard, { attachTo: document.body });
  const [addr, label] = wrap.findAll('input');
  await addr!.setValue(IDENTITY);
  await label!.setValue('My validator');
  await wrap.find('form').trigger('submit');
  await flushPromises();
  await vi.dynamicImportSettled();
  await flushPromises();
  return wrap;
}

describe('OnboardingWizard with a validator address', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    document.body.replaceChildren();
    create.mockRejectedValue(new ApiHttpError('validator', 422, { error: 'wallet_is_validator', validator: { vote: VOTE, identity: IDENTITY } } as never));
  });

  it('asks to add it as a validator instead of showing an error', async () => {
    const wrap = await submitIdentity();
    expect(document.body.textContent).toContain('Add as a validator?');
    expect(wrap.find('.error').exists()).toBe(false);
  });

  it('creates the validator on confirm and opens the ledger', async () => {
    createValidator.mockResolvedValue([]);
    await submitIdentity();
    const confirm = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Add validator'));
    confirm!.click();
    await flushPromises();
    expect(createValidator).toHaveBeenCalledWith(IDENTITY, 'My validator', 'slate');
    expect(push).toHaveBeenCalledWith('/transfers');
  });
});
