//! O processo que cuida do motor, no Windows. O motor e tudo o que ele abre ficam num
//! Job Object: quando este processo acaba, seja como for, o Windows encerra o que sobrou.
use crate::motor::{ARG_CUIDA, PRAZO_DO_MOTOR};
use std::io::{Read, Write};
use std::os::windows::io::AsRawHandle;
use std::os::windows::process::CommandExt;
use std::process::{Command, ExitStatus, Stdio};
use windows_sys::Win32::Foundation::HANDLE;
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JobObjectExtendedLimitInformation, SetInformationJobObject, TerminateJobObject,
};
use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

/// Este mesmo programa, para cuidar do motor. Com um console só dele, e invisível: fechar a
/// janela não derruba o motor antes de ele salvar.
pub fn comando() -> std::io::Result<Command> {
    let mut cmd = Command::new(std::env::current_exe()?);
    cmd.arg(ARG_CUIDA).creation_flags(CREATE_NO_WINDOW);
    Ok(cmd)
}

pub fn codigo(s: ExitStatus) -> Option<i32> {
    s.code()
}

/// Guardado como número, para poder ir a outra linha de execução.
#[derive(Clone, Copy)]
struct Grupo(isize);

impl Grupo {
    fn novo() -> Grupo {
        // SAFETY: os dois ponteiros podem ser nulos: um grupo comum e sem nome.
        let g = Grupo(unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) } as isize);
        g.acaba_junto(true);
        g
    }
    fn acaba_junto(self, sim: bool) {
        let mut l = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        l.BasicLimitInformation.LimitFlags = if sim { JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE } else { 0 };
        // SAFETY: `l` é do tipo que se pede, e o tamanho é o dela.
        unsafe {
            SetInformationJobObject(self.0 as HANDLE, JobObjectExtendedLimitInformation, (&raw const l).cast(), size_of_val(&l) as u32)
        };
    }
    fn encerrar(self) {
        // SAFETY: o grupo nunca é fechado antes do fim deste processo.
        unsafe { TerminateJobObject(self.0 as HANDLE, 1) };
    }
}

/// O processo que cuida do motor. Devolve o código de saída dele.
pub fn cuidar(args: &[String]) -> u8 {
    let Some((programa, args)) = args.split_first() else { return 2 };
    let grupo = Grupo::novo();
    let mut motor = match Command::new(programa).args(args).stdin(Stdio::piped()).spawn() {
        Ok(m) => m,
        Err(e) => {
            eprintln!("não consegui abrir {programa}: {e}");
            return 127;
        }
    };
    // SAFETY: os dois são válidos. O motor ainda não teve tempo de abrir nada.
    unsafe { AssignProcessToJobObject(grupo.0 as HANDLE, motor.as_raw_handle()) };
    let mut entrada = motor.stdin.take().expect("entrada em pipe");
    std::thread::spawn(move || {
        let (mut daqui, mut parte) = (std::io::stdin(), [0; 16 * 1024]);
        while let Ok(n @ 1..) = daqui.read(&mut parte) {
            if entrada.write_all(&parte[..n]).is_err() {
                break;
            }
        }
        // a tela fechou o canal, ou acabou: o motor tem um prazo para salvar e sair
        drop(entrada);
        std::thread::sleep(PRAZO_DO_MOTOR);
        grupo.encerrar();
    });
    let Ok(status) = motor.wait() else { return 1 };
    if status.success() {
        grupo.acaba_junto(false); // o que ainda roda ficou de propósito
    } else {
        grupo.encerrar();
    }
    // só cabe um byte: um código maior não pode virar 0, que é dar certo
    status.code().map_or(1, |c| u8::try_from(c).unwrap_or(1))
}
