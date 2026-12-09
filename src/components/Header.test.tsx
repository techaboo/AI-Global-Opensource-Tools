import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { Header } from './Header';

function setup() {
  const onSetToken = vi.fn();
  render(
    <Header
      dark={false} onToggleDark={vi.fn()} search="" onSearch={vi.fn()} syncing={false}
      progress={{ done: 0, total: 0 }} rateLimited={false} syncedCount={0} lastSync={0}
      onSync={vi.fn()} hasToken onSetToken={onSetToken} onlyFav={false} onToggleFav={vi.fn()}
      favCount={0} onOpenPalette={vi.fn()}
    />,
  );
  return { onSetToken, user: userEvent.setup() };
}

describe('Header token input', () => {
  it('does not clear the saved token when Enter is pressed on an empty or blank draft', async () => {
    const { onSetToken, user } = setup();
    await user.click(screen.getByLabelText('GitHub token settings'));
    const input = screen.getByLabelText('Personal access token');
    await user.type(input, '{Enter}');
    await user.type(input, '   {Enter}');
    expect(onSetToken).not.toHaveBeenCalled();
  });

  it('saves the trimmed token when Enter is pressed with a value', async () => {
    const { onSetToken, user } = setup();
    await user.click(screen.getByLabelText('GitHub token settings'));
    await user.type(screen.getByLabelText('Personal access token'), ' ghp_abc {Enter}');
    expect(onSetToken).toHaveBeenCalledExactlyOnceWith('ghp_abc');
  });
});
