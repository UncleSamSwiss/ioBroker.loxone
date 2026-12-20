import type { Control } from '../structure-file';
import type { ControlType } from './control-base';
import { ControlBase } from './control-base';

/** A node of the Energy Flow Monitor, as described in the structure file (details.nodes). */
interface EfmNode {
    uuid: string;
    nodeType: string; // Grid | Storage | Production | Load | Wallbox | Group
    title?: string;
    icon?: string;
    actualEfmState?: string; // state name ("actual0") or the state's UUID (only root-level nodes)
    isRest?: boolean; // the root node's "Rest" (devices without own meter)
    ctrlUuid?: string; // the Meter control this node takes its values from
    nodes?: EfmNode[];
}

/** Power outputs of the block (see Loxone KB "Energieflussmonitor"). */
const POWER_STATES = [
    { name: 'Ppwr', role: 'value.power.produced', desc: 'Production power (>0 producing)' },
    { name: 'Gpwr', role: 'value.power', desc: 'Grid power (>0 import, <0 export)' },
    { name: 'Spwr', role: 'value.power', desc: 'Storage power (>0 discharging, <0 charging)' },
    { name: 'Cpwr', role: 'value.power.consumption', desc: 'Consumption power' },
    {
        name: 'Rest',
        role: 'value.power.consumption',
        desc: 'Remaining power of the top-level group (devices without own meter)',
    },
];

/** Further states reported by the Miniserver (seen on firmware in Dec 2026, not in the structure-file doc). */
const EXTRA_POWER_STATES = [
    { name: 'selfConsumption', role: 'value.power.consumption', desc: 'Self-consumed production power' },
    {
        name: 'storageChargeFromProduction',
        role: 'value.power',
        desc: 'Storage charging power coming from own production',
    },
];
const EXTRA_ENERGY_STATES = [
    { name: 'totalSelfConsumption', role: 'value.energy', desc: 'Self-consumed energy' },
    {
        name: 'totalStorageChargeFromProduction',
        role: 'value.energy',
        desc: 'Storage charge energy from own production',
    },
];

/** Energy-today outputs of the block. */
const ENERGY_TODAY_STATES = [
    { name: 'Ed', role: 'value.energy.produced', desc: 'Export today' },
    { name: 'Id', role: 'value.energy.consumed', desc: 'Import today' },
    { name: 'Pd', role: 'value.energy.produced', desc: 'Production today' },
    { name: 'Cd', role: 'value.energy.consumed', desc: 'Consumption today' },
    { name: 'Scd', role: 'value.energy', desc: 'Self consumption today' },
];

/** How often the period totals are fetched from the Miniserver. */
const REFRESH_INTERVAL_MS = 5 * 60 * 1000;

/** Period views supported by the EFM "get/{viewType}" command. */
const VIEW_TYPES = ['day', 'week', 'month', 'year', 'lifetime'] as const;

/**
 * Handler for the Energy Flow Monitor ("Energiefluss") control, available since Loxone Config 13.
 *
 * Live values (Ppwr, Gpwr, Spwr, prices, CO2, actual0..N for root nodes and, where the firmware
 * lists them, the block outputs Cpwr, Rest, Ed, Id, Pd, Cd, Scd, Co2d, Yd) are pushed by the
 * Miniserver as ordinary state updates. Period values for the whole monitor (`get/{viewType}`)
 * and for every node incl. those below a Verteiler (`getNodeValue/...`) are only available on
 * request, so they are refreshed via a button state.
 */
export class EnergyFlowMonitor extends ControlBase {
    private static readonly timers = new Map<string, ioBroker.Interval | undefined>();

    /**
     * Loads the control and sets up state objects and event handlers.
     *
     * @param type The type of the control ('device' or 'channel').
     * @param uuid The unique identifier of the control.
     * @param control The control data from the structure file.
     */
    async loadAsync(type: ControlType, uuid: string, control: Control): Promise<void> {
        await this.updateObjectAsync(uuid, {
            type: type,
            common: {
                name: control.name,
                role: 'info',
            },
            native: { control },
        });

        const details = control.details || {};
        const powerUnit = this.unitFromFormat(details.actualFormat, 'kW');
        const energyUnit = this.unitFromFormat(details.totalFormat, 'kWh');
        const nodes = (details.nodes as EfmNode[] | undefined) ?? [];

        // map "actualN" state names to the root node that uses them.
        // actualEfmState is documented as the state name, but real Miniservers put the state's UUID there.
        const nodesByEfmState = new Map<string, EfmNode>();
        const states = control.states || {};
        for (const node of nodes) {
            if (!node.actualEfmState) {
                continue;
            }
            const stateName =
                node.actualEfmState in states
                    ? node.actualEfmState
                    : Object.keys(states).find(key => states[key] === node.actualEfmState);
            if (stateName) {
                nodesByEfmState.set(stateName, node);
            }
        }

        const known = [
            ...POWER_STATES.map(s => s.name),
            ...ENERGY_TODAY_STATES.map(s => s.name),
            ...EXTRA_POWER_STATES.map(s => s.name),
            ...EXTRA_ENERGY_STATES.map(s => s.name),
            'Co2d',
            'Yd',
            'Pre',
            'Pri',
            'CO2',
            ...nodesByEfmState.keys(),
        ];
        // anything new Loxone adds later still shows up as text
        await this.loadOtherControlStatesAsync(control.name, uuid, control.states, known);

        // --- live power values (signs as defined by Loxone) ---
        // Only states that the Miniserver actually lists in control.states get created,
        // so block outputs missing from older firmware are simply skipped.
        for (const st of POWER_STATES) {
            await this.createSimpleControlStateObjectAsync(
                control.name,
                uuid,
                control.states,
                st.name,
                'number',
                st.role,
                {
                    unit: powerUnit,
                    desc: st.desc,
                },
            );
        }

        for (const st of EXTRA_POWER_STATES) {
            await this.createSimpleControlStateObjectAsync(
                control.name,
                uuid,
                control.states,
                st.name,
                'number',
                st.role,
                {
                    unit: powerUnit,
                    desc: st.desc,
                },
            );
        }
        for (const st of EXTRA_ENERGY_STATES) {
            await this.createSimpleControlStateObjectAsync(
                control.name,
                uuid,
                control.states,
                st.name,
                'number',
                st.role,
                {
                    unit: energyUnit,
                    desc: st.desc,
                },
            );
        }

        // --- Cpwr: computed live if the Miniserver doesn't push it ---
        await this.createComputedConsumptionAsync(uuid, control, powerUnit);

        // --- energy today (block outputs Ed, Id, Pd, Cd, Scd) ---
        for (const st of ENERGY_TODAY_STATES) {
            await this.createSimpleControlStateObjectAsync(
                control.name,
                uuid,
                control.states,
                st.name,
                'number',
                st.role,
                {
                    unit: energyUnit,
                    desc: st.desc,
                },
            );
        }
        await this.createSimpleControlStateObjectAsync(control.name, uuid, control.states, 'Co2d', 'number', 'value', {
            unit: 'kg',
            desc: 'CO2 saved today (Pd x CO2)',
        });
        await this.createSimpleControlStateObjectAsync(control.name, uuid, control.states, 'Yd', 'number', 'value', {
            desc: 'Yield today: (Pd - Ed) x Pri + Ed x Pre',
        });

        // --- tariffs / CO2 ---
        await this.createSimpleControlStateObjectAsync(control.name, uuid, control.states, 'Pri', 'number', 'value', {
            desc: 'Import price per kWh (fixed parameter or from a spot price optimizer)',
        });
        await this.createSimpleControlStateObjectAsync(control.name, uuid, control.states, 'Pre', 'number', 'value', {
            desc: 'Export price per kWh (fixed parameter or from a spot price optimizer)',
        });
        await this.createSimpleControlStateObjectAsync(control.name, uuid, control.states, 'CO2', 'number', 'value', {
            unit: 'kg/kWh',
            desc: 'CO2 factor',
        });

        // --- root nodes with their own live state (actual0..N) ---
        for (const [stateName, node] of nodesByEfmState) {
            const label = node.title || node.nodeType;
            await this.createSimpleControlStateObjectAsync(
                control.name,
                uuid,
                control.states,
                stateName,
                'number',
                'value.power',
                {
                    name: `${control.name}: ${label}`,
                    unit: powerUnit,
                    desc: `Live value of node "${label}" (${node.nodeType})`,
                },
            );
        }

        // --- every node of the tree (meters, distributors/Verteiler, groups) ---
        const allNodes = this.flattenNodes(nodes);
        await this.adapter.setObjectNotExistsAsync(`${uuid}.nodes`, {
            type: 'channel',
            common: { name: `${control.name}: nodes` },
            native: {},
        });
        for (const node of allNodes) {
            await this.adapter.setObjectNotExistsAsync(`${uuid}.nodes.${this.nodeId(node)}`, {
                type: 'channel',
                common: { name: `${control.name}: ${node.title || node.nodeType} (${node.nodeType})` },
                native: { node: { ...node, nodes: undefined } },
            });
        }

        // --- sub-controls: e.g. the "Rest" meter of the root node (a regular Meter control) ---
        await this.loadSubControlsAsync(uuid, control);

        // --- aggregated values, fetched on demand ---
        for (const view of VIEW_TYPES) {
            await this.adapter.setObjectNotExistsAsync(`${uuid}.${view}`, {
                type: 'channel',
                common: { name: `${control.name}: ${view}` },
                native: {},
            });
        }
        const refreshAll = async (): Promise<void> => {
            for (const view of VIEW_TYPES) {
                await this.fetchViewAsync(uuid, control, view, energyUnit);
            }
            for (const view of VIEW_TYPES) {
                await this.fetchNodeValuesAsync(uuid, control, allNodes, view, energyUnit);
            }
        };

        await this.createButtonCommandStateObjectAsync(control.name, uuid, 'refresh');
        this.addStateChangeListener(`${uuid}.refresh`, refreshAll, { selfAck: true });

        // Day/week/... totals (block outputs Ed, Id, Pd, Cd, Scd, Yd) are never pushed by the
        // Miniserver, so poll them. One timer per control, replaced when the structure is reloaded.
        const old = EnergyFlowMonitor.timers.get(uuid);
        if (old) {
            this.adapter.clearInterval(old);
        }
        EnergyFlowMonitor.timers.set(
            uuid,
            this.adapter.setInterval(() => void refreshAll(), REFRESH_INTERVAL_MS),
        );
        void refreshAll();
    }

    /**
     * Requests one EFM view from the Miniserver and writes every returned number as a state,
     * e.g. `<uuid>.day.Import`, `<uuid>.month.Production`, `<uuid>.actual.Cpwr`.
     *
     * NOTE: verify the response shape against a real Miniserver; the structure-file doc only
     * describes the field names (actual: Gpwr/Ppwr/Spwr/Cpwr/Rest; periods: Export, Import,
     * Production, Charge, Discharge, Consumption, Income).
     *
     * @param uuid The unique identifier of the control.
     * @param control The control data from the structure file.
     * @param view The view type ("actual", "day", ...).
     * @param unit The unit to use for the created states.
     */
    private async fetchViewAsync(uuid: string, control: Control, view: string, unit: string): Promise<void> {
        let raw: unknown;
        try {
            raw = await this.adapter.sendCommandAsync(control.uuidAction, `get/${view}`);
        } catch (e) {
            this.adapter.log.warn(`EFM ${control.name}: get/${view} failed: ${e as Error}`);
            return;
        }

        const values = this.extractLLValue(raw);
        if (!values || typeof values !== 'object') {
            this.adapter.log.debug(`EFM ${control.name}: unexpected get/${view} response ${JSON.stringify(raw)}`);
            return;
        }

        const storageNode = this.flattenNodes((control.details?.nodes as EfmNode[] | undefined) ?? []).find(
            n => n.nodeType === 'Storage',
        );
        for (const [key, value] of Object.entries(values as Record<string, unknown>)) {
            if (typeof value !== 'number') {
                continue;
            }
            // Miniserver quirks (seen with Config 16/17, verified against the Loxone app):
            // - Charge/Discharge in the period views just repeat Export/Import; the real values come
            //   from the storage node via getNodeValue (see fetchNodeValuesAsync).
            // - Income is only correct for "day"; all other periods return the same constant.
            if (view !== 'actual' && (key === 'Charge' || key === 'Discharge') && storageNode) {
                continue;
            }
            if (key === 'Income' && view !== 'day') {
                continue;
            }
            const id = `${uuid}.${view}.${this.normalizeName(key)}`;
            await this.adapter.setObjectNotExistsAsync(id, {
                type: 'state',
                common: {
                    name: `${control.name}: ${view} ${key}`,
                    type: 'number',
                    role: key === 'Income' ? 'value' : view === 'actual' ? 'value.power' : 'value.energy',
                    unit: key === 'Income' ? this.adapter.currency : unit,
                    read: true,
                    write: false,
                },
                native: {},
            });
            await this.adapter.setStateAsync(id, value, true);
        }
    }

    /**
     * Creates `<uuid>.Cpwr` = Ppwr + Gpwr + Spwr, updated on every change of one of the three.
     * With Loxone's sign conventions (production >0, grid import >0, storage discharge >0) this
     * equals the Cpwr returned by `get/actual`. Skipped if the Miniserver pushes Cpwr itself.
     *
     * @param uuid The unique identifier of the control.
     * @param control The control data from the structure file.
     * @param unit The power unit.
     */
    private async createComputedConsumptionAsync(uuid: string, control: Control, unit: string): Promise<void> {
        const parts = ['Ppwr', 'Gpwr', 'Spwr'];
        if (!control.states || 'Cpwr' in control.states || !parts.every(p => p in control.states)) {
            return;
        }
        const id = `${uuid}.Cpwr`;
        await this.updateStateObjectAsync(
            id,
            {
                name: `${control.name}: Cpwr`,
                read: true,
                write: false,
                type: 'number',
                role: 'value.power.consumption',
                unit,
                desc: 'Consumption power, calculated as Ppwr + Gpwr + Spwr',
            },
            control.states.Ppwr,
        );

        const current: Record<string, number | undefined> = {};
        for (const part of parts) {
            this.addStateEventHandler(
                control.states[part],
                async value => {
                    current[part] = this.convertStateToFloat(value);
                    if (parts.every(p => current[p] !== undefined)) {
                        const sum = parts.reduce((acc, p) => acc + (current[p] as number), 0);
                        await this.setStateAck(id, Math.round(sum * 1000) / 1000);
                    }
                },
                `${uuid}-Cpwr-${part}`,
            );
        }
    }

    /**
     * Requests total/totalNeg of all nodes for one period via `getNodeValue/{viewType}/{uuid;uuid;...}`
     * and writes them to `<uuid>.nodes.<node>.<view>_total` / `<view>_totalNeg`.
     * Child nodes (below a Verteiler) have no live EFM state, so this is the only way to get them.
     *
     * @param uuid The unique identifier of the control.
     * @param control The control data from the structure file.
     * @param nodes All nodes of the tree.
     * @param view The view type ("day", "week", ...).
     * @param unit The energy unit.
     */
    private async fetchNodeValuesAsync(
        uuid: string,
        control: Control,
        nodes: EfmNode[],
        view: string,
        unit: string,
    ): Promise<void> {
        if (nodes.length === 0) {
            return;
        }
        let raw: unknown;
        try {
            const list = nodes.map(n => n.uuid).join(';');
            raw = await this.adapter.sendCommandAsync(control.uuidAction, `getNodeValue/${view}/${list}`);
        } catch (e) {
            this.adapter.log.warn(`EFM ${control.name}: getNodeValue/${view} failed: ${e as Error}`);
            return;
        }
        const values = this.extractLLValue(raw) as Record<string, Record<string, unknown>> | undefined;
        if (!values || typeof values !== 'object') {
            this.adapter.log.debug(`EFM ${control.name}: unexpected getNodeValue response ${JSON.stringify(raw)}`);
            return;
        }
        for (const node of nodes) {
            const nodeValues = values[node.uuid];
            if (!nodeValues || typeof nodeValues !== 'object') {
                continue;
            }
            for (const key of ['total', 'totalNeg']) {
                const value = nodeValues[key];
                if (typeof value !== 'number') {
                    continue;
                }
                const id = `${uuid}.nodes.${this.nodeId(node)}.${view}_${key}`;
                await this.adapter.setObjectNotExistsAsync(id, {
                    type: 'state',
                    common: {
                        name: `${node.title || node.nodeType}: ${view} ${key}`,
                        type: 'number',
                        role: 'value.energy',
                        unit,
                        read: true,
                        write: false,
                    },
                    native: {},
                });
                await this.adapter.setStateAsync(id, value, true);

                // storage: total = discharged, totalNeg = charged (Loxone sign convention)
                if (node.nodeType === 'Storage') {
                    const periodId = `${uuid}.${view}.${key === 'total' ? 'Discharge' : 'Charge'}`;
                    await this.adapter.setObjectNotExistsAsync(periodId, {
                        type: 'state',
                        common: {
                            name: `${control.name}: ${view} ${key === 'total' ? 'Discharge' : 'Charge'}`,
                            type: 'number',
                            role: 'value.energy',
                            unit,
                            read: true,
                            write: false,
                            desc: `Taken from storage node "${node.title || node.nodeType}"`,
                        },
                        native: {},
                    });
                    await this.adapter.setStateAsync(periodId, value, true);
                }
            }
        }
    }

    /**
     * Returns all nodes of the tree, depth first.
     *
     * @param nodes The root nodes.
     */
    private flattenNodes(nodes: EfmNode[]): EfmNode[] {
        return nodes.flatMap(n => [n, ...this.flattenNodes(n.nodes ?? [])]);
    }

    /**
     * Stable object ID for a node: its uuid (titles can change and can collide).
     *
     * @param node The node.
     */
    private nodeId(node: EfmNode): string {
        return this.normalizeName(node.uuid);
    }

    /**
     * Unwraps the typical `{"LL":{"control":...,"value":...,"Code":"200"}}` response.
     *
     * @param raw The raw response.
     */
    private extractLLValue(raw: unknown): unknown {
        let obj: any = raw;
        if (typeof obj === 'string') {
            try {
                obj = JSON.parse(obj);
            } catch {
                return undefined;
            }
        }
        const value = obj?.LL?.value ?? obj?.LL ?? obj;
        if (typeof value === 'string') {
            try {
                return JSON.parse(value);
            } catch {
                return undefined;
            }
        }
        return value;
    }

    /**
     * Extracts the unit from a Loxone format string like "%.3f kW".
     *
     * @param format The format string from the structure file.
     * @param fallback The unit to use if none can be found.
     */
    private unitFromFormat(format: unknown, fallback: string): string {
        if (typeof format !== 'string') {
            return fallback;
        }
        const match = format.match(/%[-+ 0#]*\d*(?:\.\d+)?[a-zA-Z]\s*(.*)$/);
        return match?.[1]?.trim() || fallback;
    }
}
