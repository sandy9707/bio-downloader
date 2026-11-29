'use strict';
function annotateDeliveryFailure(error,finalSavePath){
 if(error.publishedPath!==finalSavePath)return error;
 error.delivery={status:'published-cleanup-failed',publishedPath:finalSavePath,contentVerified:true,automaticRedownload:false};
 error.message='文件已校验并交付到最终目录，但中转清理或资源释放失败；请核对最终文件，勿重复下载。'+error.message;
 return error;
}
module.exports={annotateDeliveryFailure};
