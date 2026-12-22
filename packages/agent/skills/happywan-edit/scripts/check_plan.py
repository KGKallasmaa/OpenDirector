"""Check one CFR timeline and estimate a single pass over its edit tasks."""
import argparse
import csv
from fractions import Fraction
from itertools import groupby
from pathlib import Path


TASK_FIELDS = ('input_s', 'output_s', 'returned_frames')


def read_shots(path, frames):
    shots = []
    seen = set()
    cursor = 0
    with path.open(encoding='utf-8-sig', newline='') as handle:
        rows = csv.DictReader(handle, strict=True)
        names = rows.fieldnames or []
        if len(names) != len(set(names)) or not {'id', 'start', 'end', 'mode'}.issubset(names):
            raise ValueError('use unique headers including id,start,end,mode')
        for row in rows:
            if None in row or None in row.values():
                raise ValueError(f'line {rows.line_num}: wrong column count')
            shot = row['id'].strip()
            mode = row['mode']
            if not shot or shot in seen or mode not in ('keep', 'local', 'edit'):
                raise ValueError(f'line {rows.line_num}: missing or duplicate shot ID or invalid mode')
            seen.add(shot)
            start, end = int(row['start']), int(row['end'])
            if start != cursor or end <= start:
                raise ValueError(f'{shot}: expected start {cursor}, got [{start},{end})')
            cursor = end
            task = row.get('task', '').strip()
            if mode == 'edit' and 'task' in row and not task:
                raise ValueError(f'{shot}: supply a task ID for each edit when using the task column')
            if mode != 'edit' and (task or any(row.get(k) for k in TASK_FIELDS)):
                raise ValueError(f'{shot}: only edits have task data')
            row['task'] = (task or shot) if mode == 'edit' else None
            shots.append(row)
    if cursor != frames:
        raise ValueError(f'end {cursor} != {frames}')
    return shots


def check(args):
    fps = args.fps if args.working_fps is None else args.working_fps
    if min(args.fps, fps, args.frames) <= 0:
        raise ValueError('rates and frame count must be positive')
    rates = args.input_rate, args.output_rate
    if rates != (None, None) and any(r is None or r < 0 for r in rates):
        raise ValueError('provide both nonnegative prices or neither')
    shots = read_shots(args.csv, args.frames)
    incoming = outgoing = Fraction(0)
    tasks = set()
    for task, group in groupby(shots, key=lambda row: row['task']):
        if task is None:
            continue
        if task in tasks:
            raise ValueError(f'{task}: task spans disjoint ranges')
        tasks.add(task)
        rows = list(group)
        first = rows[0]
        if any(row.get(k) for row in rows[1:] for k in TASK_FIELDS):
            raise ValueError(f'{task}: only the first shot can specify task totals')
        length = int(rows[-1]['end']) - int(first['start'])
        src = Fraction(first.get('input_s') or length / fps)
        dst = Fraction(first.get('output_s') or src)
        if min(src, dst) <= 0:
            raise ValueError(f'{task}: invalid duration')
        incoming += src
        outgoing += dst
        if first.get('returned_frames'):
            actual = int(first['returned_frames'])
            if actual <= 0:
                raise ValueError(f'{task}: invalid returned_frames')
            if actual != length:
                print(f'{task}: delta={actual-length:+d} frames, review action anchors before conform')
    print(f'coverage={args.frames} frames, timeline={float(args.frames / args.fps):.4f}s, '
          f'edits={len(tasks)}, input={float(incoming):.4f}s, output={float(outgoing):.4f}s')
    if args.input_rate is None:
        print('cost unknown')
    else:
        cost = incoming * args.input_rate + outgoing * args.output_rate
        print(f'linear estimate={float(cost):.4f} (one pass, no billing rounding)')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('csv', type=Path)
    parser.add_argument('--fps', type=Fraction, required=True, help='timeline frame rate')
    parser.add_argument('--working-fps', type=Fraction, help='model input rate for frame-preserving retiming')
    parser.add_argument('--frames', type=int, required=True)
    parser.add_argument('--input-rate', type=Fraction)
    parser.add_argument('--output-rate', type=Fraction)
    try:
        check(parser.parse_args())
    except (OSError, ValueError, ZeroDivisionError, csv.Error, OverflowError) as error:
        parser.error(str(error))
