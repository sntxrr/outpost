import * as Haptics from 'expo-haptics';
import { render } from '@testing-library/react-native';
import React from 'react';
import { Text } from 'react-native';
import * as Reanimated from 'react-native-reanimated';

import { TASK_CHECK_POP_SCALE, TaskCheckMotion } from './TaskCheckMotion';

function Check({ checked, enabled }: { readonly checked: boolean; readonly enabled?: boolean }) {
  return (
    <TaskCheckMotion checked={checked} enabled={enabled} ringColor="#ff7a00" testID="motion">
      <Text>✓</Text>
    </TaskCheckMotion>
  );
}

describe('TaskCheckMotion', () => {
  let hapticSpy: jest.SpyInstance;

  beforeEach(() => {
    hapticSpy = jest.spyOn(Haptics, 'notificationAsync').mockResolvedValue(undefined);
    jest.mocked(Reanimated.withSpring).mockClear();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function popSpringCalls() {
    return jest
      .mocked(Reanimated.withSpring)
      .mock.calls.filter(([toValue]) => toValue === TASK_CHECK_POP_SCALE);
  }

  it('stays calm on first render, even for tasks that load already done', async () => {
    await render(<Check checked />);
    expect(hapticSpy).not.toHaveBeenCalled();
    expect(popSpringCalls()).toHaveLength(0);
  });

  it('pops with a success haptic when a task is ticked, and not when it is un-ticked', async () => {
    const view = await render(<Check checked={false} />);

    await view.rerender(<Check checked />);
    expect(hapticSpy).toHaveBeenCalledTimes(1);
    expect(hapticSpy).toHaveBeenCalledWith(Haptics.NotificationFeedbackType.Success);
    expect(popSpringCalls()).toHaveLength(1);

    await view.rerender(<Check checked={false} />);
    expect(hapticSpy).toHaveBeenCalledTimes(1);
    expect(popSpringCalls()).toHaveLength(1);

    // Ticking again plays again.
    await view.rerender(<Check checked />);
    expect(hapticSpy).toHaveBeenCalledTimes(2);
  });

  it('plays nothing while disabled', async () => {
    const view = await render(<Check checked={false} enabled={false} />);
    await view.rerender(<Check checked enabled={false} />);
    expect(hapticSpy).not.toHaveBeenCalled();
    expect(popSpringCalls()).toHaveLength(0);
  });
});
