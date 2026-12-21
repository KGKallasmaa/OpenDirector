import hashlib
import subprocess
import sys
import wave

import pytest

from opendirector.installation import builtin_skills


SKILL = builtin_skills() / 'happywan-edit'


def plan(tmp_path, body, *args):
    ledger = tmp_path / 'shots.csv'
    ledger.write_text('id,start,end,mode,task,input_s,output_s,returned_frames\n' + body, encoding='utf-8')
    return subprocess.run(
        [sys.executable, SKILL / 'scripts/check_plan.py', ledger, '--fps', '24000/1001',
         '--frames', '120', *args], capture_output=True, text=True, check=False,
    )


def test_grouped_shots_charge_once_and_check_returned_frames(tmp_path):
    result = plan(tmp_path, 'a,0,32,edit,A,4,7/2,77\nb,32,80,edit,A,,,\nc,80,120,keep,,,,\n',
                  '--input-rate', '1', '--output-rate', '2')
    assert result.returncode == 0, result.stderr
    assert 'A: delta=-3' in result.stdout
    assert 'estimate=11.0000' in result.stdout


def test_preserve_frames_across_rates(tmp_path):
    result = plan(tmp_path, 'a,0,120,edit,A,,,120\n', '--working-fps', '24')
    assert result.returncode == 0, result.stderr
    assert 'timeline=5.0050s' in result.stdout
    assert 'input=5.0000s' in result.stdout
    assert 'cost unknown' in result.stdout


@pytest.mark.parametrize('body', [
    'a,0,60,edit,A,,,\nb,61,120,edit,B,,,\n',
    'a,0,60,edit,A,,,\nb,59,120,edit,B,,,\n',
    'a,0,60,edit,A,,,\nb,60,120,edit,A,3,,\n',
    'a,0,40,edit,A,,,\nb,40,80,local,,,,\nc,80,120,edit,A,,,\n',
    'a,0,60,edit,A,,,\na,60,120,edit,B,,,\n',
    'a,0,120,keep,A,,,\n',
    'a,0,120,edit,A,1/0,,\n',
])
def test_invalid_plans_do_not_quote(tmp_path, body):
    result = plan(tmp_path, body)
    assert result.returncode == 2
    assert 'error:' in result.stderr
    assert 'estimate=' not in result.stdout


def test_reference_audio_distinguishes_same_length_clips(tmp_path):
    wav = tmp_path / 'segment.wav'
    pcm = b'\x01\x00' * 2000
    with wave.open(str(wav), 'wb') as stream:
        stream.setparams((1, 2, 48000, 0, 'NONE', ''))
        stream.writeframes(pcm)
    command = [sys.executable, SKILL / 'scripts/check_audio.py', wav,
               '--fps', '24', '--channels', '1', '--frames']
    for frames, expected, code in [(1, pcm, 0), (1, bytes(len(pcm)), 2), (2, pcm, 2)]:
        result = subprocess.run([*command, str(frames), '--pcm-sha256', hashlib.sha256(expected).hexdigest()],
                                capture_output=True, text=True, check=False)
        assert result.returncode == code, result.stderr


@pytest.mark.parametrize(('example', 'frames', 'delta'), [
    ('example', 600, 'T1: delta=-1'),
    ('dialogue', 2984, 'T3: delta=-1'),
    ('repair', 2984, 'repair: delta=-3'),
])
def test_example_plans(example, frames, delta):
    result = subprocess.run(
        [sys.executable, SKILL / 'scripts/check_plan.py', SKILL / f'references/{example}.csv',
         '--fps', '24' if frames == 600 else '24000/1001', '--working-fps', '24', '--frames', str(frames)],
        capture_output=True, text=True, check=True,
    )
    assert delta in result.stdout


def test_ungrouped_ledger_without_task_column(tmp_path):
    ledger = tmp_path / 'cuts.csv'
    ledger.write_text('id,start,end,mode\na,0,24,edit\nb,24,48,edit\n', encoding='utf-8')
    result = subprocess.run([sys.executable, SKILL / 'scripts/check_plan.py', ledger, '--fps', '24', '--frames', '48'],
                            capture_output=True, text=True, check=True)
    assert 'edits=2' in result.stdout
