import { useEffect } from 'react';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { MESSAGE_BODY_MAX_LENGTH } from '@app/contracts';
import { renderWithApi } from '@/shared/lib/testing';
import { useMessageEditing } from '../model/message-editing';
import { MessageEditor } from './message-editor';

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const TOKEN = '<@00000000-0000-7000-8000-0000000000aa>';

function Editor({ body }: { body: string }) {
  const editing = useMessageEditing(CHANNEL, () => 'Ann');
  const { draft, start } = editing;
  useEffect(() => {
    if (!draft) start({ id: '00000000-0000-7000-8000-000000000002', seq: '1', version: 1, body });
  }, [draft, start, body]);
  return <MessageEditor editing={editing} />;
}

describe('MessageEditor', () => {
  it('checks the length a message is stored with, not the shorter one shown (UL-841)', async () => {
    const user = userEvent.setup();
    const filler = 'x'.repeat(MESSAGE_BODY_MAX_LENGTH - TOKEN.length - 1);
    renderWithApi(<Editor body={`${TOKEN} ${filler}`} />);
    const editor = await screen.findByRole('textbox');
    expect(editor).toHaveValue(`@Ann ${filler}`);
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();

    await user.type(editor, 'y');

    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });
});
