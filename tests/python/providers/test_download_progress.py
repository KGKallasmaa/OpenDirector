import pytest

from opendirector.download_progress import DownloadSampler
from opendirector.local_h3.installer import PackageTransfer


pytestmark = pytest.mark.cpu


def test_slow_chunk_elapsed_over_six_seconds_reports_rate_eta_and_elapsed():
    now, wall = [0.0], [1000.0]
    sampler = DownloadSampler(clock=lambda: now[0], wall_clock=lambda: wall[0])
    sampler.select('weights.bin', 'downloading_weights', completed=0, total=10_000, rate_completed=0)
    sampler.update(4000, 10_000)
    now[0] = 7.0
    wall[0] = 1007.0
    value = sampler.snapshot()
    assert value['status'] == 'transferring'
    assert value['bytesPerSecond'] == pytest.approx(571.4)
    assert value['rateReady'] is True
    assert value['etaSeconds'] == 11
    assert value['etaReason'] is None
    assert value['phaseStartedAt'] == 1000000
    assert value['sampleSeconds'] == 7.0


def test_zero_byte_heartbeat_keeps_rate_and_started_then_marks_stalled():
    now, wall = [0.0], [1000.0]
    sampler = DownloadSampler(clock=lambda: now[0], wall_clock=lambda: wall[0])
    sampler.select('weights.bin', 'downloading_weights', completed=0, total=1000, rate_completed=0)
    now[0] = 2.0
    wall[0] = 1002.0
    sampler.update(500, 1000)
    now[0] = 4.0
    wall[0] = 1004.0
    sampler.update(500, 1000)
    active = sampler.snapshot()
    assert active['status'] == 'transferring'
    assert active['bytesPerSecond'] == 250.0
    assert active['completedBytes'] == 500
    assert active['phaseStartedAt'] == 1000000
    assert active['sampledAt'] == 1004000
    assert active['etaSeconds'] == 2
    now[0] = 16.0
    wall[0] = 1016.0
    stalled = sampler.heartbeat()
    assert stalled['status'] == 'stalled'
    assert stalled['bytesPerSecond'] == 250.0
    assert stalled['etaSeconds'] is None
    assert stalled['etaReason'] == 'stalled'
    assert stalled['phaseStartedAt'] == 1000000
    assert stalled['sampledAt'] == 1016000
    now[0] = 17.0
    wall[0] = 1017.0
    sampler.update(600, 1000)
    resumed = sampler.snapshot()
    assert resumed['status'] == 'transferring'
    assert resumed['bytesPerSecond'] is None
    assert resumed['completedBytes'] == 600
    assert resumed['etaReason'] == 'sampling'
    now[0] = 18.0
    wall[0] = 1018.0
    sampler.update(700, 1000)
    measured = sampler.snapshot()
    assert measured['bytesPerSecond'] == 100.0
    assert measured['etaSeconds'] == 3


def test_waiting_retry_and_verifying_states_and_sampling_reset_on_resume():
    now, wall = [0.0], [1000.0]
    sampler = DownloadSampler(clock=lambda: now[0], wall_clock=lambda: wall[0])
    sampler.select('package.7z', 'downloading_package', completed=0, total=1000, rate_completed=0)
    now[0] = 2.0
    wall[0] = 1002.0
    sampler.update(400, 1000)
    assert sampler.snapshot()['bytesPerSecond'] == 200.0
    sampler.set_status('waiting_retry', retry_attempt=2, retry_delay_seconds=5)
    waiting = sampler.snapshot()
    assert waiting['status'] == 'waiting_retry'
    assert waiting['retryAttempt'] == 2
    assert waiting['nextRetryAt'] == 1007000
    assert waiting['bytesPerSecond'] == 200.0
    assert waiting['etaSeconds'] is None and waiting['etaReason'] == 'waiting_retry'
    now[0] = 7.0
    wall[0] = 1007.0
    sampler.set_status('transferring')
    resumed = sampler.snapshot()
    assert resumed['status'] == 'transferring'
    assert resumed['completedBytes'] == 400
    assert resumed['bytesPerSecond'] is None
    assert resumed['etaSeconds'] is None and resumed['etaReason'] == 'sampling'
    assert resumed['phaseStartedAt'] == 1000000
    now[0] = 9.0
    wall[0] = 1009.0
    sampler.update(600, 1000)
    measured = sampler.snapshot()
    assert measured['bytesPerSecond'] == 100.0
    assert measured['etaSeconds'] == 4
    sampler.set_status('verifying')
    verifying = sampler.snapshot()
    assert verifying['status'] == 'verifying'
    assert verifying['bytesPerSecond'] == 100.0
    assert verifying['etaSeconds'] is None and verifying['etaReason'] == 'verifying'


def test_cross_file_selection_resets_rate_but_keeps_completed_bytes_and_phase_start():
    now, wall = [0.0], [1000.0]
    sampler = DownloadSampler(clock=lambda: now[0], wall_clock=lambda: wall[0])
    sampler.select('first.safetensors', 'downloading_weights', completed=0, total=2000, rate_completed=0)
    now[0] = 2.0
    wall[0] = 1002.0
    sampler.update(1000, 2000)
    first = sampler.snapshot()
    assert first['bytesPerSecond'] == 500.0
    now[0] = 3.0
    wall[0] = 1003.0
    sampler.select('second.safetensors', 'downloading_weights', completed=1000, total=2000, rate_completed=1000)
    switched = sampler.snapshot()
    assert switched['artifact'] == 'second.safetensors'
    assert switched['completedBytes'] == 1000
    assert switched['bytesPerSecond'] is None
    assert switched['etaReason'] == 'sampling'
    assert switched['phaseStartedAt'] == 1000000
    now[0] = 4.0
    wall[0] = 1004.0
    sampler.update(1500, 2000)
    second = sampler.snapshot()
    assert second['bytesPerSecond'] == 500.0
    assert second['completedBytes'] == 1500
    assert second['etaSeconds'] == 1
    assert second['phaseStartedAt'] == 1000000


def test_resumed_bytes_reset_sampling_baseline_without_counting_as_transfer():
    now, wall = [0.0], [1000.0]
    sampler = DownloadSampler(clock=lambda: now[0], wall_clock=lambda: wall[0])
    sampler.select('resume.bin', 'downloading_package', completed=0, total=1000, rate_completed=0)
    sampler.reset_sampling(completed=400, total=1000)
    now[0] = 2.0
    wall[0] = 1002.0
    sampler.update(600, 1000)
    value = sampler.snapshot()
    assert value['bytesPerSecond'] == 100.0
    assert value['completedBytes'] == 600
    assert value['etaSeconds'] == 4


def test_package_transfer_keeps_host_phase_started_and_explicit_states():
    now, wall = [0.0], [1000.0]
    transfer = PackageTransfer('https://secret@mirror.test/download/package.7z', 1000,
                               clock=lambda: now[0], wall_clock=lambda: wall[0])
    transfer.event({'status': 'transferring', 'completed': 200, 'total': 1000, 'resetSampling': True})
    transfer.update(200, 1000)
    now[0] = 2.0
    wall[0] = 1002.0
    transfer.update(600, 1000)
    transfer.update(600, 1000)
    value = transfer.snapshot
    assert value['step'] == 'package'
    assert value['phase'] == 'downloading_package'
    assert value['sourceHost'] == 'mirror.test' and value['fileHost'] == 'mirror.test'
    assert value['completedBytes'] == 600 and value['totalBytes'] == 1000
    assert value['bytesPerSecond'] == 200.0
    assert value['phaseStartedAt'] == 1000000
    assert value['status'] == 'transferring'
    assert 'secret' not in str(value)
    transfer.event({'status': 'waiting_retry', 'retryAttempt': 1, 'retryDelaySeconds': 4})
    retry = transfer.snapshot
    assert retry['status'] == 'waiting_retry'
    assert retry['retryAttempt'] == 1
    assert retry['nextRetryAt'] == 1006000
    assert retry['etaReason'] == 'waiting_retry'
    transfer.event({'status': 'transferring'})
    assert transfer.snapshot['bytesPerSecond'] is None
    transfer.event({'status': 'verifying'})
    verifying = transfer.snapshot
    assert verifying['status'] == 'verifying'
    assert verifying['etaSeconds'] is None and verifying['etaReason'] == 'verifying'
