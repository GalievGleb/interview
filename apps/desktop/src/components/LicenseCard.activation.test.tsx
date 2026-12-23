// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
const fixture = vi.hoisted(() => ({ activateLicense: vi.fn(), refreshLicense: vi.fn() }));
vi.mock('../context/AppContext', () => ({ useApp: () => ({ license: null, refreshLicense: fixture.refreshLicense }) }));
vi.mock('../lib/api', () => ({ api: { activateLicense: fixture.activateLicense } }));
import LicenseCard from './LicenseCard';
afterEach(cleanup);
it('shows a localized wrong-account error without displaying the private key', async () => {
  fixture.activateLicense.mockRejectedValue(new Error('Error invoking remote method account:import-license: LICENSE_ACCOUNT_MISMATCH'));
  render(<LicenseCard />);
  fireEvent.change(screen.getByPlaceholderText('SKILLCUE-…'), { target: { value: 'SKILLCUE-secret' } });
  fireEvent.click(screen.getByRole('button'));
  await waitFor(() => expect(screen.getByText(/Ключ выпущен для другого аккаунта|This key belongs to another account/)).toBeTruthy());
  expect(document.body.textContent).not.toContain('SKILLCUE-secret');
});
