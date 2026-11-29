using Brisa.Localization;
using System.Windows;
using System.Windows.Controls;
using Brisa.Models;
using Brisa.Services;

namespace Brisa;
public partial class AccountView : UserControl, IAsyncDisposable
{
    private readonly IBackendClient _backend;
    private readonly MainWindow _main;
    private readonly Action<Uri> _openExternal;
    private NativeSnapshot? _snapshot;
    private readonly CancellationTokenSource _lifetime = new();
    private Task _pending = Task.CompletedTask;
    private CancellationTokenSource? _operationLifetime;
    private Task? _leaveTask;
    private bool _closed;
    private string? _notice;
    // A legenda muda com o estado, então ela é escrita por código a partir de uma chave; a troca de
    // idioma reescreve a mesma chave em vez de deixar o texto anterior.
    private string _subtitleKey = "SignInHelper";
    private string? _subtitleNotice;
    // O pedido de dois fatores é um estado da tela, não um texto avulso: sem isto o Render do
    // finally devolvia a legenda padrão e o usuário perdia a instrução que acabara de receber.
    private bool _twoFactorPrompt;
    private readonly System.ComponentModel.PropertyChangedEventHandler _languageChanged;
    public AccountView(IBackendClient backend, MainWindow main, NativeSnapshot? snapshot, Action<Uri>? openExternal = null)
    {
        InitializeComponent(); _backend = backend; _main = main; _snapshot = snapshot;
        _openExternal = openExternal ?? (uri => System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true }));
        _languageChanged = (_, _) => { if (!_closed) Render(); };
        LocalizationManager.Current.PropertyChanged += _languageChanged;
        Render();
    }
    private void Render()
    {
        var signedIn = _snapshot?.SignedIn == true;
        SignedOutPanel.Visibility = signedIn ? Visibility.Collapsed : Visibility.Visible;
        SignedInPanel.Visibility = signedIn ? Visibility.Visible : Visibility.Collapsed;
        RegistrationPanel.Visibility = signedIn ? Visibility.Collapsed : Visibility.Visible;
        if (signedIn) _twoFactorPrompt = false;
        _subtitleKey = signedIn ? "AccountSubtitle" : _twoFactorPrompt ? "TwoFactorPrompt" : "SignInHelper";
        _subtitleNotice = signedIn ? null : _notice;
        Subtitle.Text = _subtitleNotice ?? LocalizationManager.Current[_subtitleKey];
        UsernameText.Text = _snapshot?.Username ?? "";
        ActionButton.Content = LocalizationManager.Current[signedIn ? "SignOut" : "SignIn"];
        // Signing out is only unsafe while Brisa's own tunnel is up; elevation and a foreign
        // tunnel must not hide the button, or the backend's deferred-cleanup path is
        // unreachable from the app.
        ActionButton.IsEnabled = !_closed && (!signedIn || _snapshot is not { HasOwnedTunnel: true });
        // The .conf shortcut belongs to the sign-in form: a signed-in account has no use for it.
        UseConfFile.Visibility = signedIn ? Visibility.Collapsed : Visibility.Visible;
        UseConfFile.IsEnabled = !signedIn && !_closed && _pending.IsCompleted;
    }
    private void SignUp_RequestNavigate(object sender, System.Windows.Navigation.RequestNavigateEventArgs e)
    {
        e.Handled = true;
        if (_closed) return;
        try { _openExternal(new Uri("https://account.protonvpn.com/signup?plan=free")); }
        catch
        {
            RegistrationHelp.Text = LocalizationManager.Current["SignUpHelp"];
            RegistrationHelp.Visibility = Visibility.Visible;
        }
    }
    private async void Action_Click(object sender, RoutedEventArgs e)
    {
        if (_closed || !_pending.IsCompleted) return;
        _pending = RunActionAsync();
        await _pending;
        if (!_closed) Render();
    }
    // The .conf import is a page, not a dialog: it opens Advanced in the same window, and Back
    // returns here only while signing in is still required.
    private async void UseConfFile_Click(object sender, RoutedEventArgs e)
    {
        if (_closed || !_pending.IsCompleted) return;
        UseConfFile.IsEnabled = false;
        try { await _main.ShowAdvancedAsync(AdvancedOrigin.Account); }
        finally { if (!_closed) { UseConfFile.IsEnabled = true; Render(); } }
    }
    private async Task RunActionAsync()
    {
        ActionButton.IsEnabled = false;
        UseConfFile.IsEnabled = false;
        using var operation = CancellationTokenSource.CreateLinkedTokenSource(_lifetime.Token);
        _operationLifetime = operation;
        try
        {
            CommandResult result;
            if (_snapshot?.SignedIn == true)
                result = await _main.ExecuteWithVerificationAsync("logout", (_, _) => new { }, operation.Token);
            else
            {
                var username = UsernameBox.Text; var password = PasswordInput.Password; var twoFactor = TwoFactorInput.Password;
                var trimmedUser = username?.Trim();
                if (string.IsNullOrWhiteSpace(trimmedUser) || string.IsNullOrEmpty(password))
                {
                    _notice = LocalizationManager.Current["SignInRequiredFields"];
                    Render();
                    return;
                }
                try { result = await _main.ExecuteWithVerificationAsync("login", (token, method) => new { username = trimmedUser, password, twoFactorCode = string.IsNullOrWhiteSpace(twoFactor) ? null : twoFactor, humanVerificationToken = token, humanVerificationMethod = method }, operation.Token); }
                finally { PasswordInput.Clear(); TwoFactorInput.Clear(); password = ""; twoFactor = ""; }
                if (_closed) return;
                if (!result.Success && result.Code is "TWO_FACTOR_REQUIRED" or "2FA_REQUIRED")
                {
                    _twoFactorPrompt = true;
                    _notice = null;
                    TwoFactorPanel.Visibility = Visibility.Visible;
                    Render();
                    return;
                }
                if (!result.Success && result.Code is not ("TWO_FACTOR_REQUIRED" or "2FA_REQUIRED" or "TWO_FACTOR_INVALID")) _twoFactorPrompt = false;
            }
            if (_closed) return;
            if (!result.Success) { BackendText.Show(_main, result.Code, result.Message, LocalizationManager.Current["Account"], "AccountOperationFailed"); return; }
            // A successful sign-out can still carry a warning, for example that the native
            // tunnel profile was kept because ownership could not be verified.
            if (!string.IsNullOrWhiteSpace(result.Message)) _notice = BackendText.For(result.Code, result.Message);
            using var refresh = CancellationTokenSource.CreateLinkedTokenSource(_lifetime.Token);
            refresh.CancelAfter(TimeSpan.FromSeconds(5));
            _snapshot = await _backend.SnapshotAsync(refresh.Token);
            if (!_closed) Render();
        }
        catch (OperationCanceledException) { }
        catch { if (!_closed) MessageBox.Show(_main, LocalizationManager.Current["AccountServiceUnavailable"], LocalizationManager.Current["Account"], MessageBoxButton.OK, MessageBoxImage.Error); }
        finally
        {
            if (ReferenceEquals(_operationLifetime, operation)) _operationLifetime = null;
            if (!_closed) Render();
        }
    }
    internal async Task CancelPendingAsync()
    {
        try { _operationLifetime?.Cancel(); } catch (ObjectDisposedException) { }
        // Join the account cancel path so the exit guard never starts a second one.
        await _pending;
    }
    public ValueTask DisposeAsync() => new(_leaveTask ??= LeaveAsync());
    private async Task LeaveAsync()
    {
        _closed = true; _lifetime.Cancel();
        LocalizationManager.Current.PropertyChanged -= _languageChanged;
        PasswordInput.Clear(); TwoFactorInput.Clear(); ActionButton.IsEnabled = false;
        UseConfFile.IsEnabled = false;
        // Join cancellation before Home can start another operation; a delayed
        // cancel acknowledgement must never cancel the next Connect request.
        await _pending;
        _lifetime.Dispose();
    }
}
