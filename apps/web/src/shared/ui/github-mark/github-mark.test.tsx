import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { GithubMark } from './github-mark';

describe('GithubMark', () => {
  it('is decorative and takes a class', () => {
    const { container } = render(<GithubMark className="size-4" />);

    const mark = container.querySelector('svg');
    expect(mark).toHaveAttribute('aria-hidden', 'true');
    expect(mark).toHaveClass('size-4');
  });
});
