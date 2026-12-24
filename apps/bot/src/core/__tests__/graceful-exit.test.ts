import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { sendAnnouncementMock, clearAllQueuesMock, releaseAllWorkersMock, getWorkersMock } =
    vi.hoisted(() => ({
        sendAnnouncementMock: vi.fn().mockResolvedValue(undefined),
        clearAllQueuesMock: vi.fn(),
        releaseAllWorkersMock: vi.fn(),
        getWorkersMock: vi.fn().mockReturnValue([]),
    }));

vi.mock('../announcer.js', () => ({
    sendAnnouncement: sendAnnouncementMock,
}));

vi.mock('../music-player.js', () => ({
    default: {
        clearAllQueues: clearAllQueuesMock,
    },
}));

vi.mock('../worker-pool.js', () => ({
    default: {
        releaseAllWorkers: releaseAllWorkersMock,
        getWorkers: getWorkersMock,
    },
}));

vi.mock('../logger.js', () => ({
    default: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
    },
}));

describe('handleGracefulExit', () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

    beforeEach(() => {
        vi.resetModules();
        vi.clearAllMocks();
    });

    afterEach(() => {
        exitSpy.mockClear();
    });

    it('skips shutdown announcement and exits non-zero when startup fails', async () => {
        const { handleGracefulExit } = await import('../graceful-exit.js');
        await handleGracefulExit('startupFailure', new Error('Controller failed'));

        expect(sendAnnouncementMock).not.toHaveBeenCalled();
        expect(clearAllQueuesMock).toHaveBeenCalledTimes(1);
        expect(releaseAllWorkersMock).toHaveBeenCalledTimes(1);
        expect(exitSpy).toHaveBeenCalledWith(1);
    });
});
