#import <Foundation/Foundation.h>
#import <ExpoModulesCore/EXTaskServiceInterface.h>

NS_ASSUME_NONNULL_BEGIN

@interface OutpostBackgroundRefreshTaskServiceHelper : NSObject

+ (nullable id<EXTaskServiceInterface>)sharedTaskService;

@end

NS_ASSUME_NONNULL_END
