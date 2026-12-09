import { expect } from 'vitest';
import type { Deployment, DeploymentEventItem } from '@nosana/api';

import { State } from '../../utils/index.js';

/** The deployment has recorded no event of this type. */
export function checkNoDeploymentEvent(state: State<Deployment>, type: DeploymentEventItem['type']) {
  return async () => {
    const { events } = await state.get().getEvents();
    expect(events.filter((event: DeploymentEventItem) => event.type === type)).toEqual([]);
  };
}
