'use strict';

/**
 * Narrowly focused unit tests for partner payments integration runner safety:
 * - Fails closed if Docker inspection command fails; aborts preflight without creating container or running cleanup.
 * - Refuses to proceed if container name already exists.
 * - Refuses to proceed if port 54329 is occupied.
 * - Never calls `docker rm` or deletes pre-existing containers upon conflict or creation failure.
 * - Cleanup tracks `ownContainerCreated` and only removes containers created by this invocation.
 * - `removeContainer` rejects any target other than `nuzum_test_partner_payments_54329`.
 * - Cleanup failures are visible, cause a clear failure signal, and do not hide original test errors.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const runner = require('../../scripts/run_partner_payments_integration_test');

test('Runner Safety: doesContainerExist returns true on matching container and false only when clean check succeeds', () => {
  // Case 1: Docker ps lists exact container name -> returns true
  const mockExecFound = (cmd) => {
    if (cmd.includes('docker ps')) {
      return 'nuzum_test_partner_payments_54329\n';
    }
    throw new Error('Unexpected command');
  };
  assert.equal(runner.doesContainerExist(runner.CONTAINER_NAME, mockExecFound), true);

  // Case 2: Docker ps lists container with leading slash -> returns true
  const mockExecSlash = (cmd) => {
    if (cmd.includes('docker ps')) {
      return '/nuzum_test_partner_payments_54329\n';
    }
    throw new Error('Unexpected command');
  };
  assert.equal(runner.doesContainerExist(runner.CONTAINER_NAME, mockExecSlash), true);

  // Case 3: Docker ps check succeeds cleanly with no matching container -> returns false
  const mockExecCleanEmpty = (cmd) => {
    if (cmd.includes('docker ps')) {
      return 'other_unrelated_container\n';
    }
    throw new Error('Unexpected command');
  };
  assert.equal(runner.doesContainerExist(runner.CONTAINER_NAME, mockExecCleanEmpty), false);
});

test('Runner Safety: doesContainerExist throws and aborts if Docker inspection command fails (fail-closed)', () => {
  const mockExecDockerDown = () => {
    throw new Error('Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?');
  };

  assert.throws(
    () => {
      runner.doesContainerExist(runner.CONTAINER_NAME, mockExecDockerDown);
    },
    (err) => {
      assert.match(err.message, /Docker check failed while inspecting container/);
      assert.match(err.message, /Aborting preflight/);
      return true;
    }
  );
});

test('Runner Safety: run aborts without executing docker rm if Docker inspection fails', async () => {
  const executedCommands = [];
  const mockExec = (cmd) => {
    executedCommands.push(cmd);
    if (cmd.includes('docker ps')) {
      throw new Error('daemon unavailable');
    }
    return '';
  };

  await assert.rejects(
    async () => {
      await runner.run({
        execFn: mockExec,
        spawnFn: () => ({ status: 0 }),
        checkPortFn: async () => true,
        waitForPostgresFn: async () => {}
      });
    },
    /Docker check failed while inspecting container/
  );

  const rmCommands = executedCommands.filter((cmd) => cmd.includes('docker rm'));
  assert.equal(rmCommands.length, 0, 'Must NOT invoke docker rm when Docker inspection fails');
});

test('Runner Safety: assertPreflightSafe aborts if container already exists', async () => {
  await assert.rejects(
    async () => {
      await runner.assertPreflightSafe({
        containerName: runner.CONTAINER_NAME,
        port: runner.PORT,
        host: runner.HOST,
        checkPortFn: async () => true,
        doesContainerExistFn: () => true // Container already exists!
      });
    },
    (err) => {
      assert.match(err.message, /already exists/);
      assert.match(err.message, /Aborting to avoid modifying or removing a pre-existing container/);
      return true;
    }
  );
});

test('Runner Safety: assertPreflightSafe aborts if port 54329 is in use', async () => {
  await assert.rejects(
    async () => {
      await runner.assertPreflightSafe({
        containerName: runner.CONTAINER_NAME,
        port: runner.PORT,
        host: runner.HOST,
        checkPortFn: async () => false, // Port in use!
        doesContainerExistFn: () => false
      });
    },
    (err) => {
      assert.match(err.message, /already in use by another process/);
      return true;
    }
  );
});

test('Runner Safety: run aborts without executing docker rm if container already exists', async () => {
  const executedCommands = [];
  const mockExec = (cmd) => {
    executedCommands.push(cmd);
    return '';
  };

  await assert.rejects(
    async () => {
      await runner.run({
        execFn: mockExec,
        spawnFn: () => ({ status: 0 }),
        checkPortFn: async () => true,
        doesContainerExistFn: () => true, // Container collision
        waitForPostgresFn: async () => {}
      });
    },
    /already exists/
  );

  const rmCommands = executedCommands.filter((cmd) => cmd.includes('docker rm'));
  assert.equal(rmCommands.length, 0, 'Must NOT invoke docker rm when pre-existing container is detected');
});

test('Runner Safety: run aborts without executing docker rm if port 54329 is occupied', async () => {
  const executedCommands = [];
  const mockExec = (cmd) => {
    executedCommands.push(cmd);
    return '';
  };

  await assert.rejects(
    async () => {
      await runner.run({
        execFn: mockExec,
        spawnFn: () => ({ status: 0 }),
        checkPortFn: async () => false, // Port busy
        doesContainerExistFn: () => false,
        waitForPostgresFn: async () => {}
      });
    },
    /already in use/
  );

  const rmCommands = executedCommands.filter((cmd) => cmd.includes('docker rm'));
  assert.equal(rmCommands.length, 0, 'Must NOT invoke docker rm when port is busy');
});

test('Runner Safety: run aborts without executing docker rm if docker run fails during container creation', async () => {
  const executedCommands = [];
  const mockExec = (cmd) => {
    executedCommands.push(cmd);
    if (cmd.includes('docker run')) {
      throw new Error('docker: Error response from daemon: Conflict. The container name is already in use.');
    }
    return '';
  };

  await assert.rejects(
    async () => {
      await runner.run({
        execFn: mockExec,
        spawnFn: () => ({ status: 0 }),
        checkPortFn: async () => true,
        doesContainerExistFn: () => false,
        waitForPostgresFn: async () => {}
      });
    },
    /Conflict/
  );

  const rmCommands = executedCommands.filter((cmd) => cmd.includes('docker rm'));
  assert.equal(rmCommands.length, 0, 'Must NOT invoke docker rm if docker run fails');
});

test('Runner Safety: run cleans up ONLY its own container on successful lifecycle', async () => {
  const executedCommands = [];
  const mockExec = (cmd) => {
    executedCommands.push(cmd);
    return '';
  };
  const mockSpawn = () => ({ status: 0 });

  await runner.run({
    execFn: mockExec,
    spawnFn: mockSpawn,
    checkPortFn: async () => true,
    doesContainerExistFn: () => false,
    waitForPostgresFn: async () => {}
  });

  const rmCommands = executedCommands.filter((cmd) => cmd.includes('docker rm'));
  assert.equal(rmCommands.length, 1, 'Must invoke docker rm exactly once after own container was created');
  assert.match(rmCommands[0], new RegExp(`docker rm -f ${runner.CONTAINER_NAME}`));
  assert.doesNotMatch(rmCommands[0], /PostgreSQL_For_Odoo/);
});

test('Runner Safety: removeContainer strictly rejects any container name other than CONTAINER_NAME', () => {
  assert.throws(
    () => {
      runner.removeContainer('PostgreSQL_For_Odoo', () => {});
    },
    /Refusing to remove unexpected container/
  );

  assert.throws(
    () => {
      runner.removeContainer('nuzum_workflow_audit', () => {});
    },
    /Refusing to remove unexpected container/
  );

  assert.throws(
    () => {
      runner.removeContainer('some_random_container', () => {});
    },
    /Refusing to remove unexpected container/
  );
});

test('Runner Safety: removeContainer throws an explicit error when docker rm fails', () => {
  const mockExecFail = () => {
    throw new Error('permission denied');
  };

  assert.throws(
    () => {
      runner.removeContainer(runner.CONTAINER_NAME, mockExecFail);
    },
    (err) => {
      assert.match(err.message, /Cleanup failed: could not remove container/);
      assert.match(err.message, /permission denied/);
      return true;
    }
  );
});

test('Runner Safety: run reports cleanup failure with clear failure signal when tests succeed', async () => {
  const mockExec = (cmd) => {
    if (cmd.includes('docker rm')) {
      throw new Error('docker daemon disconnect during rm');
    }
    return '';
  };
  const mockSpawn = () => ({ status: 0 });

  await assert.rejects(
    async () => {
      await runner.run({
        execFn: mockExec,
        spawnFn: mockSpawn,
        checkPortFn: async () => true,
        doesContainerExistFn: () => false,
        waitForPostgresFn: async () => {}
      });
    },
    (err) => {
      assert.match(err.message, /Cleanup failed: could not remove container/);
      assert.match(err.message, /docker daemon disconnect during rm/);
      return true;
    }
  );
});

test('Runner Safety: run preserves original error and reports cleanup failure when both fail', async () => {
  const mockExec = (cmd) => {
    if (cmd.includes('docker rm')) {
      throw new Error('cleanup rm failed');
    }
    return '';
  };
  // Migration or test step fails with a primary error
  const mockSpawn = () => ({ status: 1 });

  await assert.rejects(
    async () => {
      await runner.run({
        execFn: mockExec,
        spawnFn: mockSpawn,
        checkPortFn: async () => true,
        doesContainerExistFn: () => false,
        waitForPostgresFn: async () => {}
      });
    },
    (err) => {
      // Must preserve the primary test failure AND report cleanup failure
      assert.match(err.message, /Database migration failed with exit code 1/);
      assert.match(err.message, /Additionally, Cleanup failed: could not remove container/);
      assert.ok(err.cleanupError, 'cleanupError should be attached to primary error');
      return true;
    }
  );
});

test('Runner Safety: run forwards custom testFiles to test runner process', async () => {
  const spawnedCalls = [];
  const mockExec = () => '';
  const mockSpawn = (cmd, args) => {
    spawnedCalls.push({ cmd, args });
    return { status: 0 };
  };

  await runner.run({
    execFn: mockExec,
    spawnFn: mockSpawn,
    checkPortFn: async () => true,
    doesContainerExistFn: () => false,
    waitForPostgresFn: async () => {},
    testFiles: ['backend/tests/p2p-postgres.integration.test.js']
  });

  const testCall = spawnedCalls.find((call) => call.args && call.args.includes('--test'));
  assert.ok(testCall, 'Test command must have been executed with --test');
  assert.ok(
    testCall.args.includes('backend/tests/p2p-postgres.integration.test.js'),
    'Test command must receive the specified testFile'
  );
});

