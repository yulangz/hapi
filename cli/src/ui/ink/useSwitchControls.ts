import { useCallback, useEffect, useRef, useState } from 'react';
import { useInput, type Key } from 'ink';

// Ink's Key type is incomplete - these properties exist at runtime but aren't typed
type ExtendedKey = Key & {
    sequence?: string;
    name?: string;
};

export type ConfirmationMode = 'exit' | 'switch' | null;
export type ActionInProgress = 'exiting' | 'switching' | null;

export function useSwitchControls(opts: {
    onExit?: () => void;
    onSwitch?: () => void;
    confirmationTimeoutMs?: number;
    /** Some launchers stay in remote mode until their input queue drains. */
    allowExitWhileSwitching?: boolean;
}): {
    confirmationMode: ConfirmationMode;
    actionInProgress: ActionInProgress;
} {
    const [confirmationMode, setConfirmationMode] = useState<ConfirmationMode>(null);
    const [actionInProgress, setActionInProgress] = useState<ActionInProgress>(null);
    const confirmationTimeoutRef = useRef<NodeJS.Timeout | null>(null);
    // Ink can deliver multiple keypresses before React commits the next render.
    const confirmationRef = useRef<ConfirmationMode>(null);
    const actionRef = useRef<ActionInProgress>(null);
    const { onExit, onSwitch, allowExitWhileSwitching } = opts;
    const confirmationTimeoutMs = opts.confirmationTimeoutMs ?? 15000;

    const resetConfirmation = useCallback(() => {
        confirmationRef.current = null;
        setConfirmationMode(null);
        if (confirmationTimeoutRef.current) {
            clearTimeout(confirmationTimeoutRef.current);
            confirmationTimeoutRef.current = null;
        }
    }, []);

    const setConfirmationWithTimeout = useCallback((mode: Exclude<ConfirmationMode, null>) => {
        confirmationRef.current = mode;
        setConfirmationMode(mode);
        if (confirmationTimeoutRef.current) {
            clearTimeout(confirmationTimeoutRef.current);
        }
        confirmationTimeoutRef.current = setTimeout(() => {
            resetConfirmation();
        }, confirmationTimeoutMs);
    }, [confirmationTimeoutMs, resetConfirmation]);

    const readKeyString = useCallback((keyLike: unknown, prop: 'name' | 'sequence'): string | undefined => {
        if (!keyLike || typeof keyLike !== 'object') return undefined;
        if (!(prop in keyLike)) return undefined;
        const value = (keyLike as Record<string, unknown>)[prop];
        return typeof value === 'string' ? value : undefined;
    }, []);

    useEffect(() => {
        return () => {
            if (confirmationTimeoutRef.current) {
                clearTimeout(confirmationTimeoutRef.current);
            }
        };
    }, []);

    useInput(useCallback(async (input, key: ExtendedKey) => {
        const action = actionRef.current;
        const confirmation = confirmationRef.current;
        const ctrlC = key.ctrl && input === 'c';
        const canExitDuringSwitch = action === 'switching' && allowExitWhileSwitching && ctrlC;
        if (action && !canExitDuringSwitch) {
            return;
        }

        if (ctrlC) {
            if (!onExit) {
                if (confirmation) {
                    resetConfirmation();
                }
                try {
                    process.kill(process.pid, 'SIGINT');
                } catch {
                    process.exit(130);
                }
                return;
            }
            if (confirmation === 'exit') {
                actionRef.current = 'exiting';
                resetConfirmation();
                setActionInProgress('exiting');
                // RPC switches are invisible to this hook and can finish during the display delay.
                if (!allowExitWhileSwitching) await new Promise(resolve => setTimeout(resolve, 100));
                onExit();
            } else {
                setConfirmationWithTimeout('exit');
            }
            return;
        }

        const keySequence = readKeyString(key, 'sequence');
        const keyName = readKeyString(key, 'name');
        const sequence = keySequence ?? input;
        const sequenceString = typeof sequence === 'string' ? sequence : '';
        const isKeyRelease = sequenceString.length > 0
            && /^\u001b\[[0-9;]*:3u$/.test(sequenceString);
        const csiUMatch = sequenceString.length > 0
            ? sequenceString.match(/^\u001b\[(\d+)(?:;(\d+))?u$/)
            : null;
        const csiUCodepoint = csiUMatch ? Number(csiUMatch[1]) : null;
        const isCsiUSpace = csiUCodepoint === 32;
        const isSpace = Boolean(onSwitch) && !isKeyRelease && (input === ' ' || keyName === 'space' || isCsiUSpace);
        const hasPrintableInput = typeof input === 'string' && input.length > 0;

        if (isSpace) {
            if (confirmation === 'switch') {
                resetConfirmation();
                actionRef.current = 'switching';
                setActionInProgress('switching');
                await new Promise(resolve => setTimeout(resolve, 100));
                if (actionRef.current === 'switching') onSwitch?.();
            } else {
                setConfirmationWithTimeout('switch');
            }
            return;
        }

        if (confirmation && hasPrintableInput && !isKeyRelease) {
            resetConfirmation();
        }
    }, [
        allowExitWhileSwitching,
        onExit,
        onSwitch,
        resetConfirmation,
        setConfirmationWithTimeout
    ]));

    return {
        confirmationMode,
        actionInProgress
    };
}
