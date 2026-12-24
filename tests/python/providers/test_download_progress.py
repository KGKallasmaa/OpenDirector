import time
import pytest

from opendirector.download_progress import DownloadHeartbeat, DownloadSampler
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
    stalled = sampler.snapshot()
    assert stalled['status'] == 'stalled'
    assert stalled['bytesPerSecond'] == 250.0
    assert stalled['etaSeconds'] is None
    assert stalled['etaReason'] == 'stalled'
    assert stalled['phaseStartedAt'] == 1000000
    assert stalled['sampledAt'] == 1016000
    assert stalled['heartbeatAt'] == 1004000
    now[0] = 16.5
    wall[0] = 1016.5
    polled = sampler.snapshot()
    assert polled['sampledAt'] == 1016500
    assert polled['heartbeatAt'] == 1004000
    assert polled['status'] == 'stalled'
    now[0] = 17.0
    wall[0] = 1017.0
    sampler.update(600, 1000)
    resumed = sampler.snapshot()
    assert resumed['status'] == 'transferring'
    assert resumed['bytesPerSecond'] is None
    assert resumed['completedBytes'] == 600
    assert resumed['etaReason'] == 'sampling'
    assert resumed['heartbeatAt'] == 1017000
    now[0] = 18.0
    wall[0] = 1018.0
    sampler.update(700, 1000)
    measured = sampler.snapshot()
    assert measured['bytesPerSecond'] == 100.0
    assert measured['etaSeconds'] == 3
    assert measured['heartbeatAt'] == 1018000


def test_progress_at_twenty_second_intervals_keeps_rate_eta_and_stall_between_updates():
    now, wall = [0.0], [1000.0]
    sampler = DownloadSampler(clock=lambda: now[0], wall_clock=lambda: wall[0])
    sampler.select('slow.bin', 'downloading_weights', completed=0, total=1000, rate_completed=0)
    now[0] = 20.0
    wall[0] = 1020.0
    sampler.update(200, 1000)
    first = sampler.snapshot()
    assert first['status'] == 'transferring'
    assert first['bytesPerSecond'] == 10.0
    assert first['etaSeconds'] == 80
    assert first['heartbeatAt'] == 1020000
    now[0] = 35.0
    wall[0] = 1035.0
    between = sampler.snapshot()
    assert between['status'] == 'transferring'
    assert between['bytesPerSecond'] == 10.0
    assert between['etaSeconds'] == 80
    assert between['heartbeatAt'] == 1020000
    assert between['sampledAt'] == 1035000
    now[0] = 40.0
    wall[0] = 1040.0
    sampler.update(400, 1000)
    second = sampler.snapshot()
    assert second['status'] == 'transferring'
    assert second['bytesPerSecond'] == 10.0
    assert second['etaSeconds'] == 60
    assert second['heartbeatAt'] == 1040000
    now[0] = 66.0
    wall[0] = 1066.0
    stalled = sampler.snapshot()
    assert stalled['status'] == 'stalled'
    assert stalled['bytesPerSecond'] == 10.0
    assert stalled['etaReason'] == 'stalled'
    assert stalled['heartbeatAt'] == 1040000
    assert stalled['sampledAt'] == 1066000
    now[0] = 67.0
    wall[0] = 1067.0
    sampler.update(500, 1000)
    resumed = sampler.snapshot()
    assert resumed['status'] == 'transferring'
    assert resumed['completedBytes'] == 500
    assert resumed['bytesPerSecond'] is None
    assert resumed['etaSeconds'] is None
    assert resumed['etaReason'] == 'sampling'
    assert resumed['heartbeatAt'] == 1067000
    now[0] = 68.0
    wall[0] = 1068.0
    sampler.update(600, 1000)
    recovered = sampler.snapshot()
    assert recovered['status'] == 'transferring'
    assert recovered['completedBytes'] == 600
    assert recovered['bytesPerSecond'] == 100.0
    assert recovered['etaSeconds'] == 4
    assert recovered['etaReason'] is None


def test_slow_cadence_progress_within_adaptive_stall_window_does_not_reset_sampling():
    now, wall = [0.0], [1000.0]
    sampler = DownloadSampler(clock=lambda: now[0], wall_clock=lambda: wall[0])
    sampler.select('slow.bin', 'downloading_weights', completed=0, total=1000, rate_completed=0)
    now[0] = 20.0
    wall[0] = 1020.0
    sampler.update(200, 1000)
    assert sampler.snapshot()['bytesPerSecond'] == 10.0
    now[0] = 40.0
    wall[0] = 1040.0
    sampler.update(400, 1000)
    now[0] = 53.0
    wall[0] = 1053.0
    sampler.update(500, 1000)
    within_window = sampler.snapshot()
    assert within_window['status'] == 'transferring'
    assert within_window['completedBytes'] == 500
    assert within_window['bytesPerSecond'] == pytest.approx(7.7)
    assert within_window['etaReason'] is None
    assert within_window['etaSeconds'] == 65
    now[0] = 70.0
    wall[0] = 1070.0
    assert sampler.snapshot()['status'] == 'stalled'
    now[0] = 71.0
    wall[0] = 1071.0
    sampler.update(600, 1000)
    assert sampler.snapshot()['bytesPerSecond'] is None
    assert sampler.snapshot()['etaReason'] == 'sampling'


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


def test_absolute_retry_deadline_survives_later_backoff_and_relative_fallback():
    now, wall = [0.0], [1000.0]
    transfer = PackageTransfer('https://mirror.test/model.bin', 1000,
                               clock=lambda: now[0], wall_clock=lambda: wall[0])
    transfer.event({'status': 'waiting_retry', 'retryAttempt': 1,
                    'retryDelaySeconds': 1, 'nextRetryAt': 1001000})
    first = transfer.snapshot
    assert first['status'] == 'waiting_retry'
    assert first['retryAttempt'] == 1
    assert first['nextRetryAt'] == 1001000
    wall[0] = 1000.4
    transfer.event({'status': 'waiting_retry', 'retryAttempt': 2,
                    'retryDelaySeconds': 8, 'nextRetryAt': 1008400})
    later = transfer.snapshot
    assert later['retryAttempt'] == 1
    assert later['nextRetryAt'] == 1001000
    wall[0] = 1000.5
    transfer.event({'status': 'waiting_retry', 'retryAttempt': 1,
                    'retryDelaySeconds': 0.2, 'nextRetryAt': 1000700})
    assert transfer.snapshot['nextRetryAt'] == 1000700
    transfer.event({'status': 'transferring'})
    wall[0] = 1001.0
    transfer.event({'status': 'waiting_retry', 'retryAttempt': 3, 'retryDelaySeconds': 4})
    relative = transfer.snapshot
    assert relative['retryAttempt'] == 3
    assert relative['nextRetryAt'] == 1005000


def test_retry_resume_keeps_rate_and_eta_without_counting_replayed_prefix():
    now, wall = [0.0], [1000.0]
    total = 3 * 1024 * 1024
    transfer = PackageTransfer('https://mirror.test/download/package.7z', total,
                               clock=lambda: now[0], wall_clock=lambda: wall[0])
    transfer.event({'status': 'transferring', 'completed': 0, 'total': total, 'resetSampling': True})
    transfer.update(0, total)
    now[0] = 2.0
    wall[0] = 1002.0
    transfer.update(1024 * 1024, total)
    first = transfer.snapshot
    assert first['bytesPerSecond'] == 524288.0
    assert first['etaSeconds'] == 4
    transfer.event({'status': 'waiting_retry', 'retryAttempt': 1, 'retryDelaySeconds': 1})
    waiting = transfer.snapshot
    assert waiting['status'] == 'waiting_retry'
    assert waiting['completedBytes'] == 1024 * 1024
    assert waiting['bytesPerSecond'] == 524288.0
    assert waiting['etaReason'] == 'waiting_retry'
    now[0] = 3.0
    wall[0] = 1003.0
    transfer.event({'status': 'transferring'})
    resumed = transfer.snapshot
    assert resumed['completedBytes'] == 1024 * 1024
    assert resumed['bytesPerSecond'] is None
    assert resumed['etaReason'] == 'sampling'
    now[0] = 5.0
    wall[0] = 1005.0
    transfer.update(2 * 1024 * 1024, total)
    next_value = transfer.snapshot
    assert next_value['bytesPerSecond'] == 524288.0
    assert next_value['etaSeconds'] == 2


def test_download_heartbeat_advances_only_while_active():
    sampler = DownloadSampler()
    sampler.select('slow.bin', 'downloading_weights', completed=0, total=1000, rate_completed=0)
    initial = sampler.snapshot()
    with DownloadHeartbeat(sampler, interval=0.01):
        deadline = time.monotonic() + 1
        while time.monotonic() < deadline:
            current = sampler.snapshot()
            if current['heartbeatAt'] > initial['heartbeatAt']:
                break
            time.sleep(0.01)
        else:
            pytest.fail('active downloader heartbeat did not advance')
    stopped_at = sampler.snapshot()['heartbeatAt']
    time.sleep(0.04)
    stopped = sampler.snapshot()
    assert stopped['heartbeatAt'] == stopped_at
    assert stopped['sampledAt'] >= initial['sampledAt']
