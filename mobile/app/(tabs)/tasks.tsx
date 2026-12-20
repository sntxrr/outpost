import React, { memo } from 'react';

import { TasksScreen } from '@/screens/tasks';

const MemoizedTasksTabScreen = memo(function TasksTabScreen() {
  return <TasksScreen />;
});

export default MemoizedTasksTabScreen;
